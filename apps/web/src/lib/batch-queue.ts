/**
 * #343 批量视频生产：批次存储 + 调度器（复用现有 render job 队列，不新建队列）。
 *
 * 设计边界（契约 §343）：
 * - 子任务 = 现有 `POST /api/projects/{id}/render` 的渲染任务（进程内直调路由，语义与页面完全一致：
 *   预检 422、审核门 409、项目忙 409 全部原样成为子任务失败/延后原因）；
 * - 并发上限 = 单批次同时处于 queued+running 的子任务数 ≤ concurrency（worker 本身单并发，
 *   批次只是控制入队深度，配置放开后 worker 扩容即生效）；
 * - 批次取消只取消未开始（pending/queued），running 让它跑完；
 * - 重试只把 failed 子任务放回 pending；
 * - 调度顺序 = 批次 priority 降序、同优先级先到先得；服务重启后由 tick 对账恢复（job 表是唯一事实源）。
 */
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { db } from './db';
import { readProductionTemplates } from './production-templates';
import { POST as renderPost } from '@/app/api/projects/[id]/render/route';

export type BatchItemStatus = 'pending' | 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
export type BatchStatus = 'running' | 'completed' | 'cancelling' | 'cancelled';

export type BatchItem = {
  id: string;
  projectId: string;
  preset: 'full' | 'draft';
  status: BatchItemStatus;
  jobId?: string;
  error?: string;
  outputPath?: string;
  updatedAt: string;
};

export type Batch = {
  id: string;
  name: string;
  priority: number;
  concurrency: number;
  templateId?: string;
  allowIssues: boolean;
  confirmRisks: boolean;
  status: BatchStatus;
  createdAt: string;
  updatedAt: string;
  items: BatchItem[];
};

export type BatchRejection = { index: number; projectId: string; reason: string };
export type BatchSummary = { total: number } & Record<BatchItemStatus, number>;

export const MAX_BATCH_ITEMS = 50;
export const MAX_BATCH_CONCURRENCY = 8;

const ACTIVE_ITEM: BatchItemStatus[] = ['pending', 'queued', 'running'];

export function batchesDir(): string {
  return resolve(process.cwd(), '../..', 'data', 'batches');
}

const batchFile = (id: string) => resolve(batchesDir(), `${id}.json`);

export class BatchError extends Error {
  constructor(message: string, readonly status = 400, readonly code?: string) {
    super(message);
  }
}

async function writeBatch(batch: Batch) {
  const target = batchFile(batch.id);
  await mkdir(dirname(target), { recursive: true });
  const temporary = `${target}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(batch, null, 2), 'utf8');
  await rename(temporary, target);
}

export async function readBatch(id: string): Promise<Batch | null> {
  try {
    return JSON.parse(await readFile(batchFile(id), 'utf8')) as Batch;
  } catch {
    return null;
  }
}

export async function listBatches(): Promise<Batch[]> {
  try {
    const names = (await readdir(batchesDir())).filter(name => name.endsWith('.json'));
    const batches = await Promise.all(names.map(name => readBatch(name.slice(0, -5))));
    return batches.filter((batch): batch is Batch => batch !== null)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  } catch {
    return [];
  }
}

export function summarize(batch: Batch): BatchSummary {
  const summary = { total: batch.items.length, pending: 0, queued: 0, running: 0, succeeded: 0, failed: 0, cancelled: 0 } as BatchSummary;
  for (const item of batch.items) summary[item.status] += 1;
  return summary;
}

/** 批次对外摘要（列表/详情共用，供 MCP 与页面同口径消费）。 */
export function batchView(batch: Batch) {
  return { ...batch, summary: summarize(batch) };
}

async function projectBusyRender(projectId: string): Promise<boolean> {
  return Boolean(await db.job.count({ where: { projectId, kind: 'render', status: { in: ['queued', 'running', 'cancelling'] } } }));
}

export type CreateBatchInput = {
  name?: unknown;
  priority?: unknown;
  concurrency?: unknown;
  templateId?: unknown;
  allowIssues?: unknown;
  confirmRisks?: unknown;
  items?: unknown;
};

/**
 * 创建批次：逐项校验（项目存在/有分镜/无在途渲染/批内不重复），部分合法部分拒绝；
 * 全部拒绝则不落盘。模板 steps.render 关闭时整单拒绝（#344 步骤开关消费点）。
 */
export async function createBatch(input: CreateBatchInput): Promise<{ batch: Batch; rejected: BatchRejection[] }> {
  const rawItems = input.items;
  if (!Array.isArray(rawItems) || rawItems.length === 0) throw new BatchError('items 不能为空');
  if (rawItems.length > MAX_BATCH_ITEMS) throw new BatchError(`单批最多 ${MAX_BATCH_ITEMS} 个子任务`);
  const priority = input.priority === undefined ? 0 : Number(input.priority);
  if (!Number.isInteger(priority) || priority < -100 || priority > 100) throw new BatchError('priority 必须是 -100..100 的整数');
  const concurrency = input.concurrency === undefined ? 1 : Number(input.concurrency);
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > MAX_BATCH_CONCURRENCY) {
    throw new BatchError(`concurrency 必须是 1..${MAX_BATCH_CONCURRENCY} 的整数`);
  }

  let template: Awaited<ReturnType<typeof readProductionTemplates>>[number] | undefined;
  if (input.templateId !== undefined && input.templateId !== null && input.templateId !== '') {
    if (typeof input.templateId !== 'string') throw new BatchError('templateId 必须是字符串');
    template = (await readProductionTemplates()).find(item => item.id === input.templateId);
    if (!template) throw new BatchError('找不到这个制作方案，可能已被删除', 404, 'template_not_found');
    if (!template.steps.render) throw new BatchError(`制作方案「${template.name}」关闭了渲染步骤，无法批量渲染`, 400, 'step_disabled');
  }

  const rejected: BatchRejection[] = [];
  const accepted: BatchItem[] = [];
  const seenProjects = new Set<string>();
  const now = new Date().toISOString();
  for (const [index, raw] of rawItems.entries()) {
    const record = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
    const projectId = typeof record.projectId === 'string' ? record.projectId.trim() : '';
    const reject = (reason: string) => rejected.push({ index, projectId, reason });
    if (!projectId) { reject('缺少 projectId'); continue; }
    if (seenProjects.has(projectId)) { reject('同一批次内重复提交该项目'); continue; }
    seenProjects.add(projectId);
    const project = await db.project.findUnique({ where: { id: projectId }, select: { id: true, storyboardJson: true } });
    if (!project) { reject('项目不存在'); continue; }
    if (!project.storyboardJson) { reject('项目还没有分镜，无法渲染'); continue; }
    if (await projectBusyRender(projectId)) { reject('项目已有排队或运行中的渲染任务'); continue; }
    const preset = record.preset === 'draft' || (record.preset === undefined && template?.renderPreset === 'draft') ? 'draft' : 'full';
    accepted.push({ id: String(index), projectId, preset, status: 'pending', updatedAt: now });
  }
  if (!accepted.length) {
    throw new BatchError(`没有可提交的子任务：${rejected.map(item => `#${item.index} ${item.reason}`).join('；')}`, 400, 'all_rejected');
  }

  const batch: Batch = {
    id: randomUUID(),
    name: typeof input.name === 'string' && input.name.trim() ? input.name.trim().slice(0, 60) : `批量渲染 ${now.slice(5, 16).replace('T', ' ')}`,
    priority,
    concurrency,
    ...(template ? { templateId: template.id } : {}),
    allowIssues: input.allowIssues === true,
    confirmRisks: input.confirmRisks === true,
    status: 'running',
    createdAt: now,
    updatedAt: now,
    items: accepted,
  };
  await writeBatch(batch);
  return { batch, rejected };
}

// ── 对账：job 表是唯一事实源，服务重启后由 tick 自动恢复 ──────────────────────

const nowIso = () => new Date().toISOString();

async function reconcileItem(batch: Batch, item: BatchItem): Promise<void> {
  if (!item.jobId || (item.status !== 'queued' && item.status !== 'running')) return;
  const job = await db.job.findUnique({
    where: { id: item.jobId },
    select: { status: true, error: true, failureCode: true, outputPath: true },
  });
  const stamp = nowIso();
  if (!job) {
    item.status = 'failed';
    item.error = '渲染任务记录不存在（可能已被清理）';
    item.updatedAt = stamp;
    return;
  }
  if (job.status === 'completed') {
    item.status = 'succeeded';
    item.outputPath = job.outputPath ?? `data/projects/${item.projectId}/output/${item.jobId}.mp4`;
    item.error = undefined;
  } else if (job.status === 'failed') {
    item.status = 'failed';
    item.error = job.error || job.failureCode || '渲染失败';
    item.outputPath = undefined;
  } else if (job.status === 'cancelled') {
    item.status = 'cancelled';
    item.error = undefined;
  } else if (job.status === 'queued') {
    item.status = 'queued';
  } else {
    // running / cancelling / paused 都还是在途。
    item.status = 'running';
  }
  item.updatedAt = stamp;
}

/** 只把状态同步到 item（GET 详情用，纯读侧）。 */
export async function reconcileBatch(batch: Batch): Promise<Batch> {
  for (const item of batch.items) await reconcileItem(batch, item);
  const active = batch.items.some(item => ACTIVE_ITEM.includes(item.status));
  if (batch.status === 'running' && !active) batch.status = 'completed';
  if (batch.status === 'cancelling' && !active) batch.status = 'cancelled';
  batch.updatedAt = nowIso();
  await writeBatch(batch);
  return batch;
}

// ── 释放：进程内直调渲染路由，与页面/单任务完全同一入口（预检/审核门/忙态语义原样生效） ──

type ReleaseOutcome = 'queued' | 'deferred' | 'failed';

async function releaseItem(batch: Batch, item: BatchItem): Promise<ReleaseOutcome> {
  if (await projectBusyRender(item.projectId)) return 'deferred';
  const request = new Request(`http://localhost/api/projects/${item.projectId}/render`, {
    method: 'POST',
    body: JSON.stringify({ preset: item.preset, allowIssues: batch.allowIssues, confirmRisks: batch.confirmRisks }),
  });
  let response: Response;
  try {
    response = await renderPost(request, { params: Promise.resolve({ id: item.projectId }) });
  } catch (error) {
    item.status = 'failed';
    item.error = error instanceof Error ? error.message : '渲染提交失败';
    item.updatedAt = nowIso();
    return 'failed';
  }
  const payload = await response.json().catch(() => ({})) as { jobId?: string; error?: string; code?: string };
  if (response.status === 202 && payload.jobId) {
    item.jobId = payload.jobId;
    item.status = 'queued';
    item.error = undefined;
    item.outputPath = `data/projects/${item.projectId}/output/${payload.jobId}.mp4`;
    item.updatedAt = nowIso();
    try {
      const job = await db.job.findUnique({ where: { id: payload.jobId }, select: { inputJson: true } });
      if (job) {
        const input = job.inputJson ? JSON.parse(job.inputJson) : {};
        await db.job.update({ where: { id: payload.jobId }, data: { inputJson: JSON.stringify({ ...input, batchId: batch.id, batchItemId: item.id }) } });
      }
    } catch {
      // 批次标记写失败不影响主流程；item.jobId 已可追踪。
    }
    return 'queued';
  }
  // 项目忙（含并发竞态的 509/500）→ 留 pending 下一轮再试；其余 4xx/审核门/预检 = 明确失败，隔离不阻断他项。
  if (response.status === 409 && (payload.code === 'project_busy' || !payload.code)) return 'deferred';
  if (response.status >= 500) return 'deferred';
  item.status = 'failed';
  item.error = payload.error || `渲染提交失败（HTTP ${response.status}）`;
  item.updatedAt = nowIso();
  return 'failed';
}

/** 全局在途上限：默认 1（契约「默认沿用 worker 单并发」），BATCH_QUEUE_LIMIT 配置放开。 */
function globalQueueLimit(): number {
  const configured = Number(process.env.BATCH_QUEUE_LIMIT ?? 1);
  return Number.isInteger(configured) && configured >= 1 ? configured : 1;
}

/**
 * 一个调度周期：对账 → 取消未开始 → 按批次优先级与并发上限释放。
 * 定时器与测试都调它；无批次时是空操作。
 */
export async function runBatchTick(): Promise<void> {
  const batches = (await listBatches()).filter(batch => batch.status === 'running' || batch.status === 'cancelling');
  if (!batches.length) return;
  for (const batch of batches) {
    for (const item of batch.items) await reconcileItem(batch, item);
  }
  let globalSlots = globalQueueLimit()
    - batches.reduce((used, batch) => used + batch.items.filter(item => item.status === 'queued' || item.status === 'running').length, 0);
  const ordered = batches.sort((a, b) => b.priority - a.priority || a.createdAt.localeCompare(b.createdAt));
  for (const batch of ordered) {
    // 批次取消：只动未开始的（pending 直接取消；queued 用 CAS 只在仍是 queued 时取消，running 不碰）。
    if (batch.status === 'cancelling') {
      for (const item of batch.items) {
        if (item.status === 'pending') {
          item.status = 'cancelled';
          item.updatedAt = nowIso();
        } else if (item.status === 'queued' && item.jobId) {
          const changed = await db.job.updateMany({
            where: { id: item.jobId, status: 'queued' },
            data: { status: 'cancelled', stage: 'cancelled' },
          });
          if (changed.count) {
            item.status = 'cancelled';
            item.error = undefined;
            item.updatedAt = nowIso();
          }
          // count=0：任务已被 worker 领走或已终态 → 留给下轮对账，绝不取消在跑的任务。
        }
      }
      if (!batch.items.some(item => ACTIVE_ITEM.includes(item.status))) batch.status = 'cancelled';
      batch.updatedAt = nowIso();
      await writeBatch(batch);
      continue;
    }
    const activeInBatch = batch.items.filter(item => item.status === 'queued' || item.status === 'running').length;
    if (activeInBatch === 0 && !batch.items.some(item => item.status === 'pending')) {
      batch.status = 'completed';
      batch.updatedAt = nowIso();
      await writeBatch(batch);
      continue;
    }
    let batchSlots = Math.min(batch.concurrency, globalSlots) - activeInBatch;
    if (batchSlots <= 0) continue;
    for (const item of batch.items) {
      if (batchSlots <= 0 || globalSlots <= 0) break;
      if (item.status !== 'pending') continue;
      const outcome = await releaseItem(batch, item);
      if (outcome === 'queued') {
        batchSlots -= 1;
        globalSlots -= 1;
      }
    }
    batch.updatedAt = nowIso();
    await writeBatch(batch);
  }
}

let schedulerTimer: ReturnType<typeof setInterval> | null = null;

/** 幂等启动调度定时器（创建/重试/详情恢复时调用；unref 不阻止进程退出）。 */
export function startBatchScheduler(): void {
  if (schedulerTimer) return;
  schedulerTimer = setInterval(() => { void runBatchTick(); }, 2500);
  (schedulerTimer as { unref?: () => void }).unref?.();
}

export function stopBatchScheduler(): void {
  if (schedulerTimer) clearInterval(schedulerTimer);
  schedulerTimer = null;
}

// ── 取消与重试 ────────────────────────────────────────────────────────────────

export async function cancelBatch(id: string): Promise<Batch> {
  const batch = await readBatch(id);
  if (!batch) throw new BatchError('批次不存在', 404, 'not_found');
  if (batch.status === 'completed' || batch.status === 'cancelled') {
    throw new BatchError(`批次已${batch.status === 'completed' ? '完成' : '取消'}，不能再取消`, 409, 'invalid_transition');
  }
  for (const item of batch.items) {
    if (item.status === 'pending') {
      item.status = 'cancelled';
      item.updatedAt = nowIso();
    } else if (item.status === 'queued' && item.jobId) {
      const changed = await db.job.updateMany({
        where: { id: item.jobId, status: 'queued' },
        data: { status: 'cancelled', stage: 'cancelled' },
      });
      if (changed.count) {
        item.status = 'cancelled';
        item.error = undefined;
        item.updatedAt = nowIso();
      }
    }
    // running 的任务按契约继续跑完。
  }
  const active = batch.items.some(item => ACTIVE_ITEM.includes(item.status));
  batch.status = active ? 'cancelling' : 'cancelled';
  batch.updatedAt = nowIso();
  await writeBatch(batch);
  return batch;
}

/** 只重放失败子任务；没有失败项 → 409。 */
export async function retryBatch(id: string): Promise<Batch> {
  const batch = await readBatch(id);
  if (!batch) throw new BatchError('批次不存在', 404, 'not_found');
  if (batch.status === 'running' || batch.status === 'cancelling') {
    throw new BatchError('批次仍在进行中，无需重试', 409, 'invalid_transition');
  }
  const failed = batch.items.filter(item => item.status === 'failed');
  if (!failed.length) throw new BatchError('没有失败的子任务可重试', 409, 'no_failed_items');
  for (const item of failed) {
    item.status = 'pending';
    item.jobId = undefined;
    item.error = undefined;
    item.outputPath = undefined;
    item.updatedAt = nowIso();
  }
  batch.status = 'running';
  batch.updatedAt = nowIso();
  await writeBatch(batch);
  return batch;
}
