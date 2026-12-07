/**
 * #340 全流程断点续跑/失败重试/局部恢复 —— 纯函数层（可单测，无 IO/DB）。
 *
 * 复用盘点（不重建）：
 * - storyboard 章节 checkpoint（`storyboard-checkpoint.json`，pipeline 内按批提交、按键校验）
 * - tts `scene.audioKey` 场景级缓存（V1.9.2 #336 起为 `p3:<input>:<artifact>` 结构）+ 发音 sidecar
 * - render 片段指纹缓存（worker `segment-cache` 读索引时校验 mp4 存在）与 resume/restart
 * - `recoverInterrupted*` 的 CAS 认领、`mergeSceneAudio` 的 revision CAS
 * 本模块只补三块缺口：统一重试策略、恢复入口的产物有效性校验、章节级失效计算。
 */
import { limitChapters, splitIntoChapters, splitPptxSlides, storyboardChapterBatches, type Chapter } from './pipeline';

// ────────────────────────────── 重试策略 ──────────────────────────────

export type RetryPolicy = { maxAttempts: number; baseMs: number; capMs: number };

export const DEFAULT_RETRY_MAX = 3;
export const DEFAULT_RETRY_BASE_MS = 1000;
export const RETRY_CAP_MS = 30_000;

function boundedInteger(value: string | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) return fallback;
  return parsed;
}

/** M2V_RETRY_MAX 默认 3（1–10）、M2V_RETRY_BASE_MS 默认 1000（0–30s）、退避上限固定 30s。 */
export function defaultRetryPolicy(env: Record<string, string | undefined> = process.env): RetryPolicy {
  return {
    maxAttempts: boundedInteger(env.M2V_RETRY_MAX, DEFAULT_RETRY_MAX, 1, 10),
    baseMs: boundedInteger(env.M2V_RETRY_BASE_MS, DEFAULT_RETRY_BASE_MS, 0, RETRY_CAP_MS),
    capMs: RETRY_CAP_MS,
  };
}

/**
 * 指数退避 + 确定性 jitter：同一 (attempt, policy) 永远得到同一结果（可测、可重放）。
 * jitter 幅度 ≤25%，小于 2 倍的增长率，因此序列在到达 capMs 前严格递增。
 */
export function backoffMs(attempt: number, policy: RetryPolicy): number {
  const safe = Math.max(1, Math.trunc(Number.isFinite(attempt) ? attempt : 1));
  const exponential = policy.baseMs * 2 ** Math.min(safe - 1, 16);
  const jitterRatio = ((safe * 2654435761) % 1009) / 1009;
  return Math.min(policy.capMs, Math.round(exponential * (1 + jitterRatio * 0.25)));
}

const TRANSIENT_MESSAGE = /fetch failed|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EPIPE|EHOSTUNREACH|socket hang up|AbortError|TimeoutError|\btimeout\b|超时|连接.{0,16}(?:失败|中断|被重设|超时|异常)|无法连接|网络(?:错误|异常|不可用|中断)/i;
const LOCKED_MESSAGE = /项目正在执行|正在执行（|已被锁定|被其他(?:窗口|操作|任务)|并发|lock file busy/i;
const TRANSIENT_CODE = /^(?:network|timeout|unavailable|retry|rate.?limit|locked|conflict)/i;
const BUSINESS_CODE = /^(?:invalid|validation|forbidden|unauthorized|not_?found|not_?supported|confirm|business|bad_?request|schema)/i;

/**
 * 分类一个失败是否值得按策略重试：
 * - 网络/超时/5xx/锁冲突（409/412/423/429 等）= true；
 * - 4xx 业务拒绝、校验错误、未知错误 = false（宁可让调用方报错，不盲重试）。
 */
export function isRetryableError(input: { status?: number; code?: string; message?: string }): boolean {
  const message = input.message ?? '';
  const code = input.code ?? '';
  if (code && TRANSIENT_CODE.test(code)) return true;
  if (code && BUSINESS_CODE.test(code)) return false;
  if (TRANSIENT_MESSAGE.test(message) || LOCKED_MESSAGE.test(message)) return true;
  if (typeof input.status !== 'number') return false;
  if (input.status >= 500) return true;
  if ([408, 409, 412, 423, 425, 429].includes(input.status)) return true;
  return false;
}

// ──────────────────────── 产物有效性校验（resume 入口统一） ────────────────────────

export type CheckpointValidation = { ok: boolean; completedChapters: number; scenes: unknown[]; reason?: string };

/**
 * 校验解析后的 storyboard checkpoint JSON。`sceneArtifactOk` 注入产物检查（如幻灯片图片
 * 存在且 size>0）：从第一个坏产物处截断前缀，只失效该节点之后的部分，不整链失败。
 */
export function validateStoryboardCheckpoint(
  parsed: unknown,
  options: { sceneArtifactOk?: (scene: unknown) => boolean } = {},
): CheckpointValidation {
  if (parsed === null || parsed === undefined || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, completedChapters: 0, scenes: [], reason: 'checkpoint_unreadable' };
  }
  const cached = parsed as { key?: unknown; completedChapters?: unknown; scenes?: unknown };
  if (typeof cached.key !== 'string' || !Number.isInteger(cached.completedChapters) || (cached.completedChapters as number) < 0 || !Array.isArray(cached.scenes)) {
    return { ok: false, completedChapters: 0, scenes: [], reason: 'checkpoint_malformed' };
  }
  if ((cached.completedChapters as number) !== cached.scenes.length) {
    return { ok: false, completedChapters: 0, scenes: [], reason: 'checkpoint_length_mismatch' };
  }
  if (options.sceneArtifactOk) {
    const firstBroken = cached.scenes.findIndex(scene => !options.sceneArtifactOk!(scene));
    if (firstBroken === 0) return { ok: false, completedChapters: 0, scenes: [], reason: 'checkpoint_artifacts_missing' };
    if (firstBroken > 0) return { ok: true, completedChapters: firstBroken, scenes: cached.scenes.slice(0, firstBroken), reason: 'checkpoint_artifacts_truncated' };
  }
  return { ok: true, completedChapters: cached.scenes.length, scenes: cached.scenes };
}

/**
 * 章节级失效：把 checkpoint 前缀回退到「不覆盖第 chapter 章」的最大有效批边界。
 * chapter 为 1 基章号；纯计算，重复应用结果不变（幂等）。
 */
export function invalidateChapter(
  cached: { key: string; completedChapters: number; scenes: unknown[] },
  boundaries: number[],
  chapter: number,
): { key: string; completedChapters: number; scenes: unknown[] } {
  const kept = Math.min(
    Math.max(0, ...boundaries.filter(boundary => boundary <= chapter - 1), 0),
    cached.completedChapters,
    cached.scenes.length,
  );
  return { key: cached.key, completedChapters: kept, scenes: cached.scenes.slice(0, kept) };
}

/** 与 pipeline 完全一致的章节拆分与批边界（失效计算依赖它，避免两套分组语义）。 */
export function storyboardingChapterLayout(project: {
  name: string;
  sourceText: string;
  importMode?: string | null;
  sourcePath?: string | null;
  slideAssetCount: number;
}): { chapters: Chapter[]; boundaries: number[] } {
  const pptxSource = project.sourcePath?.toLowerCase().endsWith('.pptx') ?? false;
  const pptxSlides = pptxSource ? splitPptxSlides(project.sourceText) : [];
  const preserveSlides = project.importMode === 'preserve' && project.slideAssetCount > 0 ? pptxSlides : [];
  const chapters = preserveSlides.length > 0
    ? preserveSlides
    : limitChapters(pptxSlides.length ? pptxSlides : splitIntoChapters(project.name, project.sourceText));
  const boundaries = storyboardChapterBatches(chapters, preserveSlides.length > 0).reduce<number[]>(
    (values, batch) => [...values, (values.at(-1) ?? 0) + batch.length], []);
  return { chapters, boundaries };
}

export type AudioArtifactProbe = { exists: boolean; size: number } | null;

/**
 * tts 场景音频能否复用（voice 批量生成的 cache-hit 统一判定）：
 * force、audioKey/输入哈希、sidecar 匹配之外，还要求音频文件存在且 size>0——
 * 0 字节的半写入产物必须失效重合成，不得静默复用。
 */
export function canReuseSceneAudio(input: {
  forceRegenerate: boolean;
  cacheKeyMatched: boolean;
  sidecarMatched?: boolean;
  artifact: AudioArtifactProbe;
}): boolean {
  if (input.forceRegenerate) return false;
  if (!input.cacheKeyMatched) return false;
  if (input.sidecarMatched === false) return false;
  return input.artifact !== null && input.artifact.exists && input.artifact.size > 0;
}

/** 失效场景音频：清掉 audioKey，下一次生成必然重合成（保留 audioSrc 直至被新产物覆盖）。幂等。 */
export function invalidateSceneAudio<TScene extends { audioKey?: string }>(scene: TScene): TScene {
  return { ...scene, audioKey: undefined };
}

// ──────────────────────── 章节重试编排（依赖注入，供路由与测试共用） ────────────────────────

export type ChapterRetryDeps = {
  readCheckpoint(): Promise<string | null>;
  writeCheckpoint(text: string): Promise<void>;
  removeCheckpoint(): Promise<void>;
  hasActiveRun(): Promise<boolean>;
  /** 依赖校验注入：checkpoint 场景引用的产物（如幻灯片图片）已失效时截断前缀。 */
  sceneArtifactOk?: (scene: unknown) => boolean;
  /** 真实实现里在一个事务里更新项目状态并创建 job；返回 null 表示并发抢占失败。 */
  queueRun(info: { chapter: number; keptChapters: number }): Promise<{ jobId: string } | null>;
};

export type ChapterRetryResult = { status: number; body: Record<string, unknown>; scheduled: boolean };

/**
 * 「失效指定章节 checkpoint 并重跑该章」的核心流程：
 * 1. 活动任务先拒（重复调用不产生第二个 job/第二次截断 → double-call == single-call）；
 * 2. checkpoint 损坏（不可解析）→ 删除该文件（节点失效，全量重做），不报错中断；
 * 3. checkpoint 有效 → 截断到 chapter 前的批边界并原子写回；
 * 4. 排队执行既有 per-chapter 恢复路径（processProject storyboarding）。
 */
export async function retryStoryboardChapter(
  deps: ChapterRetryDeps,
  input: { chapter: number; boundaries: number[] },
): Promise<ChapterRetryResult> {
  if (!Number.isInteger(input.chapter) || input.chapter < 1) {
    return { status: 400, body: { error: '章节序号无效' }, scheduled: false };
  }
  if (await deps.hasActiveRun()) {
    return { status: 409, body: { error: '项目正在执行任务，请等待完成或先恢复后再按章节重试' }, scheduled: false };
  }
  let keptChapters = 0;
  let truncated = false;
  let corrupted = false;
  let raw = await deps.readCheckpoint().catch(() => null);
  if (raw !== null) {
    let parsed: unknown = null;
    try { parsed = JSON.parse(raw); } catch { parsed = null; }
    const validation = validateStoryboardCheckpoint(parsed, deps.sceneArtifactOk ? { sceneArtifactOk: deps.sceneArtifactOk } : {});
    if (!validation.ok) {
      corrupted = true;
      await deps.removeCheckpoint().catch(() => undefined);
      raw = null;
    } else {
      const cached = parsed as { key: string; completedChapters: number; scenes: unknown[] };
      // 依赖变化（坏产物）先把前缀截到有效位置，再应用章节失效；任一收缩都原子写回一次。
      const base = { key: cached.key, completedChapters: validation.completedChapters, scenes: validation.scenes };
      const plan = invalidateChapter(base, input.boundaries, input.chapter);
      keptChapters = plan.completedChapters;
      if (plan.completedChapters < cached.completedChapters) {
        await deps.writeCheckpoint(JSON.stringify(plan));
        truncated = true;
      }
    }
  }
  const queued = await deps.queueRun({ chapter: input.chapter, keptChapters });
  if (!queued) return { status: 409, body: { error: '任务已被其他操作启动，请查看任务中心进度' }, scheduled: false };
  return {
    status: 202,
    body: {
      status: 'storyboarding',
      chapter: input.chapter,
      keptChapters: corrupted ? 0 : keptChapters,
      checkpointCorrupted: corrupted,
      checkpointTruncated: truncated,
      jobId: queued.jobId,
    },
    scheduled: true,
  };
}
