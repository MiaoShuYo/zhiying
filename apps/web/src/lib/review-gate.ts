/**
 * #342 协同审核节点（任务联动解析层）。
 *
 * 存储/状态机/开闸在 `./review-store`（零 db，worker 可导入）；本文件只做需要数据库的
 * `resolveReview`（批准/拒绝/修改并继续），并 re-export store API 供路由统一入口。
 *
 * resolve 顺序保证一致性：先做任务状态迁移（失败绝不落记录），再原子落记录+清 pending。
 * - approve/modify → 挂起任务 paused→running（与 #339 resume 路由同一 CAS 语义）；
 * - reject → paused→failed（cancel 路由只认 render kind，failed 是全 kind 通用合法终态）。
 */
import { db } from './db';
import { InvalidTransitionError, assertTransition } from './task-state';
import {
  REVIEW_ACTOR,
  REVIEW_GATE_REASON,
  deriveReviewState,
  readReviewStore,
  sanitizeNote,
  withReviewLock,
  writeReviewStore,
} from './review-store';
import type { ReviewAction, ReviewState } from './review-state';
import type { StoredReview } from './review-store';

export * from './review-store';

function parseProgress(progress: string | null): { reason?: string; kind?: string } | null {
  if (!progress) return null;
  try {
    const parsed = JSON.parse(progress) as { reason?: unknown; kind?: unknown };
    return { reason: typeof parsed.reason === 'string' ? parsed.reason : undefined, kind: typeof parsed.kind === 'string' ? parsed.kind : undefined };
  } catch {
    return null;
  }
}

export type ResolveOutcome =
  | { ok: true; state: ReviewState; record: StoredReview['history'][number]; resumedJob?: { kind: string; stage: string } }
  | { ok: false; status: number; code: 'not_awaiting' | 'already_reviewed' | 'invalid_transition'; error: string };

/**
 * 批准/拒绝/修改并继续（仅 awaiting 可动作）。
 * 任务联动只处理确实由本节点挂起的 paused 任务（progress.reason+kind 匹配），
 * 用户手动暂停的任务不受影响。
 */
export async function resolveReview(projectId: string, action: ReviewAction, note?: unknown): Promise<ResolveOutcome> {
  return withReviewLock(projectId, async () => {
    const store = await readReviewStore(projectId);
    const current = deriveReviewState(store);
    if (current.status === 'none') return { ok: false, status: 409, code: 'not_awaiting', error: '当前没有待审核内容' };
    if (current.status !== 'awaiting') {
      return { ok: false, status: 409, code: 'already_reviewed', error: current.status === 'rejected' ? '该审核已被拒绝，不能重复操作' : '该审核已批准，不能重复操作' };
    }
    const kind = store.pending!.kind;
    const at = new Date().toISOString();
    const trimmedNote = sanitizeNote(note);

    // 1) 任务联动：迁移失败不落记录（状态与记录永远一致）。
    let resumedJob: { kind: string; stage: string } | undefined;
    const job = await db.job.findFirst({ where: { projectId, status: 'paused' }, orderBy: { createdAt: 'desc' } });
    if (job) {
      const progress = parseProgress(job.progress);
      if (progress?.reason === REVIEW_GATE_REASON && progress.kind === kind) {
        try {
          if (action === 'reject') {
            assertTransition('paused', 'failed');
            const changed = await db.job.updateMany({ where: { id: job.id, status: 'paused' }, data: { status: 'failed', error: '人工审核拒绝，任务已停止。' } });
            if (!changed.count) return { ok: false, status: 409, code: 'invalid_transition', error: '任务状态已变化，请刷新后重试' };
          } else {
            assertTransition('paused', 'running');
            const message = action === 'modify' ? '已记录修改，任务继续执行' : '人工审核通过，任务继续执行';
            const changed = await db.job.updateMany({ where: { id: job.id, status: 'paused' }, data: { status: 'running', progress: JSON.stringify({ message }) } });
            if (!changed.count) return { ok: false, status: 409, code: 'invalid_transition', error: '任务状态已变化，请刷新后重试' };
            resumedJob = { kind: job.kind, stage: job.stage };
          }
        } catch (error) {
          if (error instanceof InvalidTransitionError) return { ok: false, status: 409, code: 'invalid_transition', error: error.message };
          throw error;
        }
      }
    }

    // 2) 落记录 + 清 pending（脱敏字段见 sanitizeNote；actor=单用户本机操作者，PM 裁决 B+）。
    const record = { kind, action, at, actor: REVIEW_ACTOR, ...(trimmedNote ? { note: trimmedNote } : {}) };
    store.history.push(record);
    store.pending = null;
    store.updatedAt = at;
    await writeReviewStore(projectId, store);
    return { ok: true, state: deriveReviewState(store), record, ...(resumedJob ? { resumedJob } : {}) };
  });
}
