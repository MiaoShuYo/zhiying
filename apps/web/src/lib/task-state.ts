/**
 * #339 task lifecycle: the single source of truth for job statuses, legal
 * transitions and pause/resume/cancel capabilities.
 *
 * Pure module: no Prisma, no Next imports, so routes, the worker, the task
 * centre and tests all agree on the same state machine.
 */

export const JOB_STATUSES = ['queued', 'running', 'pausing', 'paused', 'cancelling', 'cancelled', 'completed', 'failed'] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

export type JobCapabilities = { canPause: boolean; canResume: boolean; canCancel: boolean };

/** Statuses that still hold a project/worker; recovery must never treat them as abandoned. */
export const ACTIVE_JOB_STATUSES = ['queued', 'running', 'pausing', 'paused', 'cancelling'] as const;

/** A job can never leave these statuses (a retry is a new job/attempt). */
export const TERMINAL_JOB_STATUSES = ['cancelled', 'completed', 'failed'] as const;

/**
 * Only these statuses may be swept by stale-recovery. `pausing`/`paused` belong to
 * a live executor or a waiting user, so silence is expected and never a death signal.
 * The per-kind age thresholds (render 5 min, tts 15 min) stay in their recovery modules.
 */
export const STALE_ELIGIBLE_JOB_STATUSES = ['queued', 'running', 'cancelling'] as const;

/**
 * #339: statuses allowed to write a terminal `completed`.
 * `pausing` is included because the last safe point may already be behind us
 * (tts caption alignment): the pause intent is not retroactive, so the finished
 * work must land `completed` instead of being stranded in `pausing`.
 * Shared by the voice route's terminal writes so the guard cannot drift again.
 */
export const COMPLETION_WRITABLE_STATUSES = ['running', 'pausing'] as const;

export function canWriteCompletion(status: string): boolean {
  return typeof status === 'string' && (COMPLETION_WRITABLE_STATUSES as readonly string[]).includes(status);
}

/** Only render and tts execution loops can stop at a safe boundary; storyboard is a single pass. */
export const PAUSABLE_JOB_KINDS = ['render', 'tts'] as const;

const TRANSITIONS: Record<JobStatus, readonly JobStatus[]> = {
  queued: ['running', 'cancelled', 'failed'],
  running: ['pausing', 'cancelling', 'completed', 'failed'],
  // #339: `completed` is allowed here because the last safe point may already be behind
  // us (e.g. tts caption alignment). The pause intent is not retroactive; the work is
  // finished, so the job lands completed instead of being stranded in `pausing`.
  pausing: ['paused', 'completed', 'failed'],
  paused: ['running', 'cancelling', 'failed'],
  cancelling: ['cancelled', 'failed'],
  cancelled: [],
  completed: [],
  failed: [],
};

const JOB_STATUS_LABELS: Record<JobStatus, string> = {
  queued: '排队中',
  running: '执行中',
  pausing: '暂停中',
  paused: '已暂停',
  cancelling: '正在停止',
  cancelled: '已取消',
  completed: '已完成',
  failed: '失败',
};

export const jobStatusLabel = (status: string): string => JOB_STATUS_LABELS[status as JobStatus] ?? status;

export class InvalidTransitionError extends Error {
  /** Stable machine code used by the REST responses (409 + `invalid_transition`). */
  readonly code = 'invalid_transition';

  constructor(from: string, to: string) {
    super(`任务不能从「${jobStatusLabel(from)}」切换到「${jobStatusLabel(to)}」`);
    this.name = 'InvalidTransitionError';
  }
}

export function isJobStatus(value: unknown): value is JobStatus {
  return typeof value === 'string' && (JOB_STATUSES as readonly string[]).includes(value);
}

export function isActiveJobStatus(value: unknown): boolean {
  return typeof value === 'string' && (ACTIVE_JOB_STATUSES as readonly string[]).includes(value);
}

export function isPausableKind(kind: string | null | undefined): boolean {
  return typeof kind === 'string' && (PAUSABLE_JOB_KINDS as readonly string[]).includes(kind);
}

/** Whether recovery may consider this status stale at all (see STALE_ELIGIBLE_JOB_STATUSES). */
export function isStaleEligibleStatus(value: unknown): boolean {
  return typeof value === 'string' && (STALE_ELIGIBLE_JOB_STATUSES as readonly string[]).includes(value);
}

/** The executor only reports `paused`; the API only reports the intent (`pausing`). */
export function canTransition(from: string, to: string): boolean {
  if (!isJobStatus(from) || !isJobStatus(to)) return false;
  return TRANSITIONS[from].includes(to);
}

export function assertTransition(from: string, to: string): void {
  if (!canTransition(from, to)) throw new InvalidTransitionError(from, to);
}

/**
 * What the task centre / MCP may offer right now.
 * - pause: only a running, pausable job; the executor lands `paused` at its next safe point.
 * - resume: only `paused` (which pausable kinds are the only ones that can reach).
 * - cancel: queued/running/paused; `pausing` must first land `paused` (transition table).
 */
export function jobCapabilities(status: string, kind: string): JobCapabilities {
  return {
    canPause: status === 'running' && isPausableKind(kind),
    canResume: status === 'paused' && isPausableKind(kind),
    canCancel: status === 'queued' || status === 'running' || status === 'paused',
  };
}

/** Human reason for a 409 `pause_not_supported` response. */
export function pauseUnsupportedMessage(kind: string): string {
  if (kind === 'storyboard') return '故事板生成不支持暂停：它是一次连续的模型调用，请等待完成或取消。';
  return `任务类型「${kind}」不支持暂停：只有视频渲染和语音生成可以暂停。`;
}

/** Parse the free-form `Job.progress` JSON without throwing. */
export function parseJobProgress(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as unknown;
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The stable subset both pause/resume endpoints return. */
export type JobSummary = { id: string; kind: string; status: string; stage: string; progress: Record<string, unknown> | null };

export function jobSummary(job: { id: string; kind: string; status: string; stage: string; progress: string | null }): JobSummary {
  return { id: job.id, kind: job.kind, status: job.status, stage: job.stage, progress: parseJobProgress(job.progress) };
}
