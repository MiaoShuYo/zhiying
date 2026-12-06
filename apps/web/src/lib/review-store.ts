/**
 * #342 协同审核节点（存储与状态机，零 db 依赖——apps/worker 也可安全导入）。
 *
 * 存储：`data/projects/<id>/review.json`——四节点 per-project 开关、pending（挂起待审）、
 * history（审核记录）。原子写（tmp+rename）+ 进程内按项目串行锁，保证并发双批只有一个成功。
 *
 * 挂起表示：复用 #339 暂停机制——被拦任务 = `job.status:'paused'` +
 * `progress:{reason:'awaiting_human_review', kind}`。不新增任务状态、不改 task-state.ts。
 *
 * 节点语义（PM 裁决）：开闸在各阶段**完成点**（script=源解析完成、storyboard=分镜生成完成、
 * assets=语音生成完成、final=渲染完成），拦截在下一阶段**启动点**（checkReviewBlock 链式拦）。
 *
 * 审计脱敏（#368 口径）：记录只含 kind/action/at/note（≤200 字、剥控制符），
 * 绝不写入项目正文或旁白原文；单测断言序列化结果不含正文子串。
 */
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { REVIEW_KINDS } from './review-state';
import type { ReviewAction, ReviewKind, ReviewState } from './review-state';

export type StoredReview = {
  version: 1;
  nodes: Record<ReviewKind, boolean>;
  pending: { kind: ReviewKind; since: string; reason?: string } | null;
  history: Array<{ kind: ReviewKind; action: ReviewAction; at: string; actor?: string; note?: string }>;
  updatedAt: string;
};

export const REVIEW_GATE_REASON = 'awaiting_human_review';
/** 审核记录的「谁」（PM 裁决 B+：单用户本机应用，固定本机操作者，不加表不加 history 端点）。 */
export const REVIEW_ACTOR = 'local-user';

const reviewDir = (projectId: string) => resolve(process.cwd(), '../../data/projects', projectId);
const reviewPath = (projectId: string) => join(reviewDir(projectId), 'review.json');

function defaultNodes(): Record<ReviewKind, boolean> {
  return Object.fromEntries(REVIEW_KINDS.map(kind => [kind, false])) as Record<ReviewKind, boolean>;
}

export function defaultReviewStore(): StoredReview {
  return { version: 1, nodes: defaultNodes(), pending: null, history: [], updatedAt: new Date(0).toISOString() };
}

/** 读取审核状态；文件缺失返回默认（开关全关=不拦），损坏则改名留证后返回默认，不静默覆盖。 */
export async function readReviewStore(projectId: string): Promise<StoredReview> {
  const path = reviewPath(projectId);
  try {
    const raw = JSON.parse(await readFile(path, 'utf8')) as Partial<StoredReview>;
    if (raw.version !== 1 || !raw.nodes || !Array.isArray(raw.history)) throw new Error('shape mismatch');
    const nodes = { ...defaultNodes() };
    for (const kind of REVIEW_KINDS) {
      if (typeof raw.nodes[kind] === 'boolean') nodes[kind] = raw.nodes[kind]!;
    }
    const pending = raw.pending && REVIEW_KINDS.includes(raw.pending.kind) && typeof raw.pending.since === 'string'
      ? { kind: raw.pending.kind, since: raw.pending.since, ...(typeof raw.pending.reason === 'string' ? { reason: raw.pending.reason } : {}) }
      : null;
    return { version: 1, nodes, pending, history: raw.history as StoredReview['history'], updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date(0).toISOString() };
  } catch (error) {
    if (existsSync(path)) {
      await rename(path, `${path}.corrupt-${Date.now()}`).catch(() => {});
      console.warn(`[review-gate] 审核状态文件损坏已留证：${path}（${error instanceof Error ? error.message : error}）`);
    }
    return defaultReviewStore();
  }
}

export async function writeReviewStore(projectId: string, store: StoredReview): Promise<void> {
  const path = reviewPath(projectId);
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tmp, `${JSON.stringify(store, null, 2)}\n`, 'utf8');
  await rename(tmp, path);
}

/** 进程内按项目串行：并发 resolve 只有一个能观察到 awaiting 并落记录（双批必拒其一）。 */
const chains = new Map<string, Promise<unknown>>();
export function withReviewLock<T>(projectId: string, fn: () => Promise<T>): Promise<T> {
  const previous = chains.get(projectId) ?? Promise.resolve();
  const run = previous.then(fn, fn);
  chains.set(projectId, run.then(() => undefined, () => undefined));
  return run;
}

/** 脱敏：note 截断 200 字、剥控制符；空值不落。绝不接收正文类字段。 */
export function sanitizeNote(note: unknown): string | undefined {
  if (typeof note !== 'string') return undefined;
  const cleaned = note.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!cleaned) return undefined;
  return [...cleaned].slice(0, 200).join('');
}

/** 派生 James 消费的 ReviewState：pending 优先，其次最近一次记录（modify→approved）。 */
export function deriveReviewState(store: StoredReview): ReviewState {
  if (store.pending) {
    return { status: 'awaiting', kind: store.pending.kind, requestedAt: store.pending.since, ...(store.pending.reason ? { reason: store.pending.reason } : {}) };
  }
  const latest = store.history[store.history.length - 1];
  if (!latest) return { status: 'none' };
  return {
    status: latest.action === 'reject' ? 'rejected' : 'approved',
    kind: latest.kind,
    record: { action: latest.action, at: latest.at, ...(latest.actor ? { actor: latest.actor } : {}), ...(latest.note ? { note: latest.note } : {}) },
  };
}

export type GateDecision = { hang: boolean; state: ReviewState };

/**
 * 阶段**完成点**开闸（PM 裁决的四节点位置）：
 * - 节点开关关闭且无待审 → 不动；
 * - 已有 pending（无论哪个节点）→ 保持（链式，不覆盖）；
 * - 开关打开且无 pending → 写 pending。
 */
export async function openReviewGate(projectId: string, kind: ReviewKind, reason?: string): Promise<GateDecision> {
  return withReviewLock(projectId, async () => {
    const store = await readReviewStore(projectId);
    if (store.pending) return { hang: true, state: deriveReviewState(store) };
    if (!store.nodes[kind]) return { hang: false, state: deriveReviewState(store) };
    store.pending = { kind, since: new Date().toISOString(), ...(reason ? { reason } : {}) };
    store.updatedAt = new Date().toISOString();
    await writeReviewStore(projectId, store);
    return { hang: true, state: deriveReviewState(store) };
  });
}

/**
 * 阶段**启动点**拦截（只读，不写入）：存在任一 pending 即拦住——下游阶段统一被链式挂起。
 * 用于分镜生成前、语音生成前、渲染创建前、交付/导出前。
 */
export async function checkReviewBlock(projectId: string): Promise<GateDecision> {
  const store = await readReviewStore(projectId);
  return { hang: Boolean(store.pending), state: deriveReviewState(store) };
}

/** per-project 节点开关（严格校验：未知键/非布尔值一律拒，#344 C4 的教训）。 */
export async function setReviewNodes(projectId: string, input: unknown): Promise<{ ok: true; nodes: Record<ReviewKind, boolean> } | { ok: false; error: string }> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { ok: false, error: '节点配置必须是对象' };
  const record = input as Record<string, unknown>;
  const unknownKeys = Object.keys(record).filter(key => !REVIEW_KINDS.includes(key as ReviewKind));
  if (unknownKeys.length > 0) return { ok: false, error: `未知审核节点：${unknownKeys.join('、')}` };
  const invalid = Object.entries(record).filter(([, value]) => typeof value !== 'boolean');
  if (invalid.length > 0) return { ok: false, error: `节点开关必须是布尔值：${invalid.map(([key]) => key).join('、')}` };
  return withReviewLock(projectId, async () => {
    const store = await readReviewStore(projectId);
    store.nodes = { ...store.nodes, ...(record as Partial<Record<ReviewKind, boolean>>) };
    store.updatedAt = new Date().toISOString();
    await writeReviewStore(projectId, store);
    return { ok: true, nodes: store.nodes };
  });
}
