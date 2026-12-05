/**
 * One-shot automatic video generation (#338).
 *
 * This is an orchestrator, not a second implementation of the pipeline: every step
 * calls the same REST endpoints the page calls, in the order the page uses them,
 * so MCP and UI cannot drift apart.
 *
 *   source → storyboard → voice → render → export
 *
 * The plan is a pure projection of the caller's constraints; the executor reads
 * live project state and performs at most one idempotent action per call. Both are
 * driven by the same `buildAutoPlan`, which is what keeps "计划" and "执行" from
 * disagreeing.
 *
 * Failures are never converted into progress: a failed job surfaces its own error
 * text and the run stops (retries stay an explicit, separate call).
 */

import { createHash } from 'node:crypto';
import { LONG_TIMEOUT_MS } from './config.js';
import type { ApiClient } from './api.js';
import type { ToolContext } from './registry.js';

// ---------------------------------------------------------------------------
// Constraints
// ---------------------------------------------------------------------------

/** Mirrors `STYLE_IDS` in apps/web/src/lib/brand-kit-ui.ts (not importable here). */
export const KNOWN_STYLE_IDS = ['minimal-tech', 'clean-light', 'academic', 'social-short', 'whiteboard'] as const;
export const KNOWN_ASPECT_RATIOS = ['16:9', '9:16'] as const;

/** Project statuses where the pipeline is still working server-side. */
const PIPELINE_ACTIVE = new Set(['created', 'extracting', 'analyzing', 'storyboarding']);
/** Job statuses where an executor is still holding the work. */
const JOB_ACTIVE = new Set(['queued', 'running', 'cancelling', 'pausing', 'paused']);

export type AutoInput = {
  topic?: string;
  sourceText?: string;
  name?: string;
  aspectRatio?: string;
  styleId?: string;
  language?: string;
  durationSeconds?: number;
  /** Opt in to the page's two confirmation buttons (blocking preflight / risks). */
  allowIssues?: boolean;
};

export type ConstraintReport = {
  name: string;
  value: unknown;
  /** Whether the backend actually enforces it (never faked — see `handling`). */
  enforced: boolean;
  /** How this run treats it. */
  handling: string;
  /** Present only when `enforced` is false. */
  reason?: string;
};

export type AutoStep = {
  index: number;
  key: 'source' | 'storyboard' | 'voice' | 'render' | 'export';
  title: string;
  detail: string;
  /** The REST endpoint this step drives. */
  api: string;
};

export type AutoPlan = {
  planId: string;
  input: AutoInput;
  constraints: ConstraintReport[];
  steps: AutoStep[];
  notes: string[];
};

export type ValidationResult =
  | { ok: true; input: AutoInput }
  | { ok: false; errors: string[] };

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * Validate every constraint up front and collect *all* problems, so a client fixes
 * its call in one round trip instead of iterating on a single error.
 */
export function validateAutoInput(raw: Record<string, unknown>): ValidationResult {
  const errors: string[] = [];

  const topic = raw.topic === undefined || raw.topic === null || raw.topic === '' ? undefined : String(raw.topic);
  const sourceText = raw.sourceText === undefined || raw.sourceText === null || raw.sourceText === '' ? undefined : String(raw.sourceText);
  const name = raw.name === undefined || raw.name === null || raw.name === '' ? undefined : String(raw.name);
  const aspectRatio = raw.aspectRatio === undefined || raw.aspectRatio === null ? undefined : String(raw.aspectRatio);
  const styleId = raw.styleId === undefined || raw.styleId === null ? undefined : String(raw.styleId);
  const language = raw.language === undefined || raw.language === null || raw.language === '' ? undefined : String(raw.language);
  const durationSeconds = raw.durationSeconds === undefined || raw.durationSeconds === null ? undefined : raw.durationSeconds;
  const allowIssues = raw.allowIssues === undefined || raw.allowIssues === null ? undefined : raw.allowIssues;

  if (allowIssues !== undefined && typeof allowIssues !== 'boolean') {
    errors.push('allowIssues 必须是布尔值');
  }

  if (!isNonEmptyString(topic) && !isNonEmptyString(sourceText)) {
    errors.push('缺少必填参数：必须提供 topic（主题）或 sourceText（资料原文）之一');
  }
  if (topic && topic.length > 500) errors.push('topic 最多 500 个字符');
  if (sourceText && sourceText.length > 2_000_000) errors.push('sourceText 最多 2000000 个字符');
  if (sourceText && sourceText.trim().length < 30) errors.push('sourceText 至少 30 个字符（与页面「正文需为 30 到 2000000 个字符」一致）');

  if (name !== undefined && (name.length > 100 || !name.trim())) errors.push('name 需为 1 到 100 个字符');

  if (aspectRatio !== undefined && !(KNOWN_ASPECT_RATIOS as readonly string[]).includes(aspectRatio)) {
    errors.push(`aspectRatio 只支持 ${KNOWN_ASPECT_RATIOS.join(' / ')}，收到「${aspectRatio}」`);
  }
  if (styleId !== undefined && !(KNOWN_STYLE_IDS as readonly string[]).includes(styleId)) {
    errors.push(`styleId 只支持 ${KNOWN_STYLE_IDS.join('、')}，收到「${styleId}」`);
  }
  if (language !== undefined && !/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(language)) {
    errors.push(`language 不是合法的语言标签：「${language}」`);
  }
  if (durationSeconds !== undefined) {
    if (typeof durationSeconds !== 'number' || !Number.isFinite(durationSeconds)) {
      errors.push('durationSeconds 必须是数字（秒）');
    } else if (durationSeconds < 10 || durationSeconds > 7200) {
      errors.push('durationSeconds 需在 10 到 7200 秒之间');
    }
  }

  if (errors.length) return { ok: false, errors };
  return {
    ok: true,
    input: {
      ...(isNonEmptyString(topic) ? { topic: topic.trim() } : {}),
      ...(isNonEmptyString(sourceText) ? { sourceText } : {}),
      ...(name ? { name: name.trim() } : {}),
      ...(aspectRatio ? { aspectRatio } : {}),
      ...(styleId ? { styleId } : {}),
      ...(language ? { language } : {}),
      ...(typeof durationSeconds === 'number' ? { durationSeconds } : {}),
      ...(typeof allowIssues === 'boolean' ? { allowIssues } : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// Plan (pure)
// ---------------------------------------------------------------------------

/** Deterministic id for a set of constraints, so a plan can be referred to later. */
export function planIdOf(input: AutoInput): string {
  const canonical = JSON.stringify(Object.fromEntries(Object.entries(input).sort(([a], [b]) => a.localeCompare(b))));
  return `plan-${createHash('sha256').update(canonical, 'utf8').digest('hex').slice(0, 16)}`;
}

/**
 * Turn a bare topic into source material the existing pipeline accepts.
 *
 * The pipeline requires ≥30 characters of正文 (it validates that before analysis),
 * and every project passes through the extraction→review gate. This is plain string
 * templating — no model call — so the actual writing still happens in the existing
 * 「资料→分析→分镜」chain exactly as it does for material pasted into the page.
 */
export function resolveSourceText(input: AutoInput): string {
  if (isNonEmptyString(input.sourceText)) return input.sourceText;
  const topic = (input.topic ?? '').trim();
  return [
    '请围绕以下主题制作一支知识讲解视频的完整文案资料。',
    '',
    `主题：${topic}`,
    '',
    '要求：面向普通观众，先给出核心概念，再解释关键原理，最后给出一到两个实际应用；内容需可自然拆分为多个讲解场景。',
  ].join('\n');
}

function constraintReports(input: AutoInput): ConstraintReport[] {
  const reports: ConstraintReport[] = [
    {
      name: 'aspectRatio',
      value: input.aspectRatio ?? '16:9',
      enforced: true,
      handling: `传入 POST /api/projects 的 aspectRatio 字段，${input.aspectRatio ? '按所给值' : '未指定时使用默认 16:9'}`,
    },
    {
      name: 'styleId',
      value: input.styleId ?? 'minimal-tech',
      enforced: true,
      handling: `传入 POST /api/projects 的 styleId 字段，${input.styleId ? '按所给值' : '未指定时使用默认 minimal-tech'}`,
    },
    {
      name: 'language',
      value: input.language ?? null,
      enforced: false,
      handling: '仅记录。旁白语言跟随资料正文的语言：现有服务没有项目级语言字段，提供对应语言的 sourceText 即可得到该语言的成品',
      reason: '现有服务无内容语言字段（language-switcher 仅切换界面文案）',
    },
    {
      name: 'durationSeconds',
      value: input.durationSeconds ?? null,
      enforced: false,
      handling: '仅记录。实际时长 = 分镜各场景 duration 之和，由模型按内容自行分配',
      reason: '现有服务无项目级目标时长字段',
    },
    {
      name: 'source',
      value: input.sourceText
        ? `sourceText(${input.sourceText.length} 字符)`
        : `topic：${input.topic ?? '（未提供）'} → 资料正文 ${resolveSourceText(input).length} 字符（固定模板，无模型调用）`,
      enforced: true,
      handling: '作为资料正文提交给既有「资料→分析→分镜」链路；本工具不新造 LLM 调用',
    },
    {
      name: 'allowIssues',
      value: input.allowIssues ?? false,
      enforced: true,
      handling: input.allowIssues
        ? '渲染时自动携带 allowIssues + confirmRisks，等价于页面上手动点「确认风险并继续」'
        : '默认 false：导出前检查发现阻断项时如实报错，不代用户放行；需要放行请在提交时显式传 true',
      ...(input.allowIssues ? {} : { reason: '默认不绕过导出前检查（与页面默认行为一致）' }),
    },
  ];
  return reports;
}

/**
 * Build the execution plan. Pure: same input ⇒ same plan, and the executor uses
 * exactly these steps, so the plan can never describe something else.
 */
export function buildAutoPlan(input: AutoInput): AutoPlan {
  return {
    planId: planIdOf(input),
    input,
    constraints: constraintReports(input),
    steps: [
      { index: 1, key: 'source', title: '资料准备', detail: '把主题/正文作为资料提交，由既有分析与分镜模型展开（与页面「使用此正文生成分镜」同一接口）', api: 'POST /api/projects/{id}/source' },
      { index: 2, key: 'storyboard', title: '分镜生成', detail: '建项目时自动排队，服务端完成章节拆分与旁白/视觉生成', api: 'POST /api/projects → 服务端 processProject' },
      { index: 3, key: 'voice', title: '场景语音', detail: '分镜就绪后逐场景合成语音（已合成的场景自动跳过，不重复扣费）', api: 'POST /api/projects/{id}/voice/generate' },
      { index: 4, key: 'render', title: '视频渲染', detail: '语音齐全后提交渲染，复用片段缓存', api: 'POST /api/projects/{id}/render' },
      { index: 5, key: 'export', title: '导出成品', detail: '渲染完成后返回成片路径与下载地址', api: 'GET /api/projects/{id}/exports + /output' },
    ],
    notes: [
      '每一步都调用页面同款接口，MCP 与页面行为一致。',
      '任一步失败即停并返回真实错误，不会把失败报成成功；重试请显式调用既有重试工具。',
      '破坏性/外发操作沿用 #368 确认令牌体系（本编排链路本身不含破坏性步骤）。',
    ],
  };
}

// ---------------------------------------------------------------------------
// Execution state
// ---------------------------------------------------------------------------

export type AutoPhase = 'running' | 'completed' | 'failed';

export type AutoRunState = {
  projectId: string;
  planId: string;
  /** 1-based index into the plan steps. */
  stepIndex: number;
  step: AutoStep['key'];
  phase: AutoPhase;
  /**
   * Set only when the run actually needs something done *now*. Waiting on an
   * active job, a failure and completion all omit it — without this distinction a
   * poll would happily re-submit voice while a synthesis is already running.
   */
  action?: 'source' | 'voice' | 'render';
  /** Human-readable Chinese description of where the run stands right now. */
  message: string;
  /** The job currently driving this step, when there is one. */
  job?: { id: string; kind: string; status: string; stage: string; error?: string };
  /** Populated once the run completes. */
  output?: { jobId: string; path: string; url: string };
  plan: AutoPlan;
};

type ProjectSnapshot = {
  id: string;
  status: string;
  storyboard?: { scenes?: { audioSrc?: string | null }[] } | null;
  jobs?: { id: string; kind: string; status: string; stage: string; error?: string | null }[];
};

const STEP_TITLES: Record<AutoStep['key'], string> = {
  source: '资料准备',
  storyboard: '分镜生成',
  voice: '场景语音',
  render: '视频渲染',
  export: '导出成品',
};

function stepIndexOf(key: AutoStep['key']): number {
  return { source: 1, storyboard: 2, voice: 3, render: 4, export: 5 }[key];
}

function asSnapshot(payload: unknown): ProjectSnapshot | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const record = payload as ProjectSnapshot;
  if (typeof record.id !== 'string' || typeof record.status !== 'string') return null;
  return record;
}

function latestJob(jobs: readonly { id: string; kind: string; status: string; stage: string; error?: string | null }[] | undefined, kind: string) {
  return (jobs ?? []).find(job => job.kind === kind);
}

function hasActiveJob<T extends { status: string }>(jobs: readonly T[] | undefined): T | undefined {
  return (jobs ?? []).find(job => JOB_ACTIVE.has(job.status));
}

function allScenesHaveAudio(snapshot: ProjectSnapshot): boolean {
  const scenes = snapshot.storyboard?.scenes;
  if (!Array.isArray(scenes) || scenes.length === 0) return false;
  return scenes.every(scene => typeof scene.audioSrc === 'string' && scene.audioSrc.length > 0);
}

async function fetchProject(ctx: ToolContext, projectId: string): Promise<{ snapshot: ProjectSnapshot | null; result: unknown }> {
  const response = await ctx.api.request('GET', `/api/projects/${encodeURIComponent(projectId)}`);
  if (!response.ok) return { snapshot: null, result: response };
  return { snapshot: asSnapshot(response.data), result: response.data };
}

/**
 * Read the current state and decide what the next action is. Does not perform it,
 * so `zhiying_auto_status` can report without side effects if needed.
 */
export async function readAutoRun(ctx: ToolContext, projectId: string, plan: AutoPlan): Promise<AutoRunState | { error: string }> {
  const { snapshot } = await fetchProject(ctx, projectId);
  if (!snapshot) return { error: `项目不存在或无法读取：${projectId}` };

  const jobs = snapshot.jobs;
  const activeJob = hasActiveJob(jobs);
  const storyboardJob = latestJob(jobs, 'storyboard');
  const renderJob = latestJob(jobs, 'render');
  const failedJob = (jobs ?? []).find(job => job.status === 'failed');

  const state = (step: AutoStep['key'], phase: AutoPhase, message: string, extra: Partial<AutoRunState> = {}): AutoRunState => ({
    projectId,
    planId: plan.planId,
    stepIndex: stepIndexOf(step),
    step,
    phase,
    message,
    plan,
    ...extra,
  });

  const jobInfo = (job: NonNullable<ReturnType<typeof latestJob>>) => ({ id: job.id, kind: job.kind, status: job.status, stage: job.stage, ...(job.error ? { error: job.error } : {}) });

  // 1. A failed run stops here and reports the upstream reason verbatim.
  if (snapshot.status === 'failed') {
    const step = failedJob?.kind === 'storyboard' ? 'storyboard' : failedJob?.kind === 'tts' ? 'voice' : failedJob?.kind === 'render' ? 'render' : 'source';
    return state(step, 'failed', failedJob?.error ?? '任务失败，但服务端未返回错误详情', failedJob ? { job: jobInfo(failedJob) } : {});
  }

  // 2. An executor still holds the work.
  if (activeJob) {
    const step = activeJob.kind === 'storyboard' ? 'storyboard' : activeJob.kind === 'tts' ? 'voice' : 'render';
    return state(step, 'running', `等待${STEP_TITLES[step]}完成（${activeJob.kind} ${activeJob.status}/${activeJob.stage}）`, { job: jobInfo(activeJob) });
  }

  // 3. The pipeline is working without a job record yet.
  if (PIPELINE_ACTIVE.has(snapshot.status)) {
    return state('storyboard', 'running', `资料处理中：${snapshot.status}`);
  }

  // 4. Review gate — the page clears it with "使用此正文生成分镜" (same endpoint).
  if (snapshot.status === 'awaiting_source_review') {
    return state('source', 'running', '资料已抽取，待提交正文进入分镜（将自动提交，与页面同一接口）', { action: 'source' });
  }

  // 5. Storyboard not usable yet.
  if (!snapshot.storyboard || !Array.isArray(snapshot.storyboard.scenes) || snapshot.storyboard.scenes.length === 0) {
    if (storyboardJob?.status === 'failed') {
      return state('storyboard', 'failed', storyboardJob.error ?? '分镜生成失败', { job: jobInfo(storyboardJob) });
    }
    return state('storyboard', 'running', '分镜尚未生成');
  }

  // 6. Voice.
  if (!allScenesHaveAudio(snapshot)) {
    return state('voice', 'running', '分镜已就绪，等待场景语音合成', { action: 'voice' });
  }

  // 7. Render / export.
  if (renderJob?.status === 'completed') {
    return state('export', 'completed', '成片已生成', {
      output: {
        jobId: renderJob.id,
        path: `data/projects/${projectId}/output/${renderJob.id}.mp4`,
        url: `/api/projects/${projectId}/output?jobId=${encodeURIComponent(renderJob.id)}`,
      },
    });
  }
  if (renderJob && (renderJob.status === 'failed' || renderJob.status === 'cancelled')) {
    return state('render', 'failed', renderJob.error ?? `渲染任务${renderJob.status === 'cancelled' ? '已取消' : '失败'}`, { job: jobInfo(renderJob) });
  }
  if (renderJob) {
    return state('render', 'running', `渲染中（${renderJob.status}/${renderJob.stage}）`, { job: jobInfo(renderJob) });
  }
  return state('render', 'running', '语音已就绪，等待提交渲染', { action: 'render' });
}

/**
 * Perform at most one idempotent action for the run, then re-read state.
 * Only a state that explicitly asks for an action is acted on: waiting on an
 * active job, a failure and completion all return without a request, so polling
 * (or two callers at once) can never double-submit.
 */
export async function advanceAutoRun(ctx: ToolContext, projectId: string, plan: AutoPlan): Promise<AutoRunState | { error: string }> {
  const current = await readAutoRun(ctx, projectId, plan);
  if ('error' in current) return current;
  if (current.phase !== 'running' || !current.action) return current;

  const action = current.action;
  const { snapshot } = await fetchProject(ctx, projectId);
  if (!snapshot) return { error: `项目不存在或无法读取：${projectId}` };

  if (action === 'source') {
    // Same call the page's「使用此正文生成分镜」button makes.
    const source = await ctx.api.request('GET', `/api/projects/${encodeURIComponent(projectId)}/source`);
    if (!source.ok) return { error: `读取资料正文失败：${(source as { error: { message: string } }).error.message}` };
    const text = (source.data as { sourceText?: unknown })?.sourceText;
    if (!isNonEmptyString(text)) return { error: '资料正文为空，无法进入分镜（请提供至少 30 字符的正文）' };
    const submitted = await ctx.api.request('POST', `/api/projects/${encodeURIComponent(projectId)}/source`, { json: { text } });
    if (!submitted.ok) return { error: `提交资料失败：${(submitted as { error: { message: string } }).error.message}` };
    return readAutoRun(ctx, projectId, plan);
  }

  if (action === 'voice') {
    // Synchronous upstream call (40–90s+ per batch): use the long budget, not the
    // 30s client default, or every voice step would abort mid-synthesis (#337-B).
    const generated = await ctx.api.request('POST', `/api/projects/${encodeURIComponent(projectId)}/voice/generate`, {
      json: {},
      timeoutMs: LONG_TIMEOUT_MS,
    });
    if (!generated.ok) return { error: `语音生成失败：${(generated as { error: { message: string } }).error.message}` };
    return readAutoRun(ctx, projectId, plan);
  }

  if (action === 'render') {
    // `allowIssues`/`confirmRisks` are only sent when the caller opted in at
    // submission time; otherwise a blocking preflight issue surfaces as a real
    // failure instead of being silently waved through.
    const accept = plan.input.allowIssues === true;
    const started = await ctx.api.request('POST', `/api/projects/${encodeURIComponent(projectId)}/render`, {
      json: { preset: 'full', ...(accept ? { allowIssues: true, confirmRisks: true } : {}) },
    });
    if (!started.ok) return { error: `提交渲染失败：${(started as { error: { message: string } }).error.message}` };
    return readAutoRun(ctx, projectId, plan);
  }

  return current;
}

// ---------------------------------------------------------------------------
// Orchestration driver
// ---------------------------------------------------------------------------

export type AutoDriverOptions = {
  /** How often to advance every active run. */
  intervalMs?: number;
  /** Injected in tests; defaults to a no-op timer. */
  setTimer?: (callback: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearTimer?: (handle: ReturnType<typeof setInterval>) => void;
};

/**
 * Keeps active runs moving without the client having to poll: each tick advances
 * every run by one step. A run is dropped once it completes or fails, so a stuck
 * project cannot spin forever — the next `zhiying_auto_status` re-registers it.
 */
export class AutoDriver {
  private readonly runs = new Map<string, AutoPlan>();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly ctx: ToolContext, private readonly options: AutoDriverOptions = {}) {}

  get active(): number {
    return this.runs.size;
  }

  track(projectId: string, plan: AutoPlan): void {
    this.runs.set(projectId, plan);
  }

  /** The plan `start` registered for this run, if this process still knows it. */
  planOf(projectId: string): AutoPlan | undefined {
    return this.runs.get(projectId);
  }

  untrack(projectId: string): void {
    this.runs.delete(projectId);
  }

  start(): void {
    if (this.timer) return;
    const ms = this.options.intervalMs ?? 15_000;
    const set = this.options.setTimer ?? ((cb, delay) => setInterval(cb, delay));
    this.timer = set(() => void this.tick(), ms);
    // Never keep the process alive just for the driver.
    (this.timer as unknown as { unref?: () => void }).unref?.();
  }

  stop(): void {
    if (!this.timer) return;
    const clear = this.options.clearTimer ?? (handle => clearInterval(handle));
    clear(this.timer);
    this.timer = null;
  }

  /** Advance every tracked run once. Failures are swallowed — the state keeps them. */
  async tick(): Promise<void> {
    for (const [projectId, plan] of [...this.runs]) {
      try {
        const state = await advanceAutoRun(this.ctx, projectId, plan);
        if ('error' in state || state.phase !== 'running') this.runs.delete(projectId);
      } catch {
        // Keep the run registered: a transient transport error should be retried
        // on the next tick rather than silently abandoning the project.
      }
    }
  }
}
