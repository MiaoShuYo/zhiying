import { createHash } from 'node:crypto';
import { after, NextResponse } from 'next/server';
import { mkdir, copyFile, readFile, writeFile, readdir, stat } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { join, resolve } from 'node:path';
import { db } from '@/lib/db';
import { getProjectLock, projectLockedResponse } from '@/lib/project-lock';
import { StoryboardSchema } from '@m2v/schema';
import {
  PRONUNCIATION_CACHE_VERSION,
  buildPronunciationAudioKey,
  buildPronunciationCacheInput,
  isPronunciationCacheHit,
  mapWordTimingsToOriginal,
  mergePronunciationWarnings,
  normalizeSynthesisArtifacts,
  normalizeToneChecks,
  readPronunciationRules,
  shouldRetryWithFallback,
  toneReadingsFor,
  toneWarningMessages,
  type PronunciationReplacement,
  type PronunciationToneCheck,
  type WordTiming,
} from '@/lib/pronunciation';
import { backoffMs, canReuseSceneAudio, defaultRetryPolicy, isRetryableError } from '@/lib/retry-policy';
import { MimoSettingsError, engineCacheTag, resolveSynthesisEngine, type SynthesisEngine } from '@/lib/mimo-tts';
import { readLocalLlmConfig } from '@/lib/local-llm-config';
import { COMPLETION_WRITABLE_STATUSES } from '@/lib/task-state';
import { voiceDirectoryName } from '@/lib/voice-id';
import { openReviewGate, checkReviewBlock } from '@/lib/review-gate';
import { BudgetExceededError, assertBudgetAllows, finalizeCall } from '@/lib/cost-ledger';
export const runtime = 'nodejs';

type SynthesisResult = {
  ok: boolean;
  status?: number;
  audioPath?: string;
  duration?: number;
  error?: string;
  detail?: string;
  warnings?: string[];
  synthesisText?: string;
  replacements?: PronunciationReplacement[];
  readings?: string[];
  strategyVersion?: number;
  toneChecks?: PronunciationToneCheck[];
  toneWarnings?: string[];
  /** #347：MiMo 在线合成的 usage（python 透传），本地 f5 为 null。 */
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number } | null;
};
type PendingAlignment = {
  sceneId: string;
  narration: string;
  audioPath: string;
  audioSrc: string;
  title: string;
  voiceId: string;
  speed: number;
  scopes: unknown[];
  pause: number;
  cacheInput: ReturnType<typeof buildPronunciationCacheInput>;
  synthesisText?: string;
  replacements: PronunciationReplacement[];
  readings?: string[];
  warnings?: string[];
  fallbackAttempted: boolean;
  /** #468 任务启动时固定的引擎，后台兜底重合成沿用同一引擎。 */
  engine?: SynthesisEngine;
};
/** 与音频同目录的 sidecar：缓存命中时仍要知道当时实际的合成文本/替换表，才能正确对齐并映射回原字。 */
type PronunciationCacheFile = {
  version: number;
  inputHash: string;
  synthesisText?: string;
  replacements: PronunciationReplacement[];
  readings?: string[];
  strategyVersion?: number;
  fallback?: boolean;
};
const PYTHON_SYNTHESIS_IDLE_TIMEOUT_MS = 2 * 60 * 60 * 1000;

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && Boolean(item.trim())) : [];
}

async function readCachedPronunciation(cacheDir: string, sceneId: string): Promise<PronunciationCacheFile | null> {
  try {
    const raw = JSON.parse(await readFile(join(cacheDir, `${sceneId}.json`), 'utf8')) as Partial<PronunciationCacheFile>;
    if (raw.version !== PRONUNCIATION_CACHE_VERSION || typeof raw.inputHash !== 'string' || !Array.isArray(raw.replacements)) return null;
    return {
      version: raw.version,
      inputHash: raw.inputHash,
      ...(typeof raw.synthesisText === 'string' ? { synthesisText: raw.synthesisText } : {}),
      replacements: raw.replacements,
      ...(Array.isArray(raw.readings) ? { readings: raw.readings.filter((item): item is string => typeof item === 'string') } : {}),
      ...(Number.isInteger(raw.strategyVersion) ? { strategyVersion: raw.strategyVersion } : {}),
      ...(typeof raw.fallback === 'boolean' ? { fallback: raw.fallback } : {}),
    };
  } catch {
    return null;
  }
}

async function writeCachedPronunciation(cacheDir: string, sceneId: string, value: PronunciationCacheFile) {
  await mkdir(cacheDir, { recursive: true });
  await writeFile(join(cacheDir, `${sceneId}.json`), JSON.stringify(value), 'utf8');
}

function requestSynthesis(service: string, text: string, voiceId: string, speed: number, scopes: unknown[], pause: number, options: { fallback?: boolean; engine?: SynthesisEngine } = {}): Promise<SynthesisResult> {
  const endpoint = new URL(`${service.replace(/\/$/, '')}/synthesize`);
  const llm = readLocalLlmConfig();
  const fields: Record<string, string> = { text, voice_id: voiceId, speed: String(speed), sentence_pause: String(pause), pronunciation_scopes: JSON.stringify(scopes), pronunciation_base: llm.baseUrl, pronunciation_model: llm.model, pronunciation_keep_alive: llm.keepAlive, pronunciation_num_ctx: String(llm.numCtx), pronunciation_stream: String(llm.stream), pronunciation_concurrency: String(llm.maxConcurrency), pronunciation_lock_dir: llm.lockDir };
  // #336: 只有高风险声调 mismatch 的第二次合成才要求 Python 走同音替字兜底；旧服务会忽略该字段。
  if (options.fallback) fields.fallback = '1';
  // #468: 任务开始时固定的引擎；local 不加字段（Python 默认 f5，行为不变），mimo 传地址与凭据。
  if (options.engine?.provider === 'mimo') {
    fields.provider = 'mimo';
    fields.mimo_base_url = options.engine.baseUrl;
    fields.mimo_api_key = options.engine.apiKey;
  }
  const payload = new URLSearchParams(fields).toString();
  const transport = endpoint.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((resolveRequest, rejectRequest) => {
    const request = transport(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded; charset=utf-8', 'content-length': Buffer.byteLength(payload) },
    }, response => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('error', rejectRequest);
      response.on('end', () => {
        try {
          const result = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Omit<SynthesisResult, 'ok'>;
          resolveRequest({ ...result, status: response.statusCode ?? 500, ok: (response.statusCode ?? 500) >= 200 && (response.statusCode ?? 500) < 300 });
        } catch { rejectRequest(new Error('Python 语音服务返回了无效响应')); }
      });
    });
    request.on('error', rejectRequest);
    request.setTimeout(PYTHON_SYNTHESIS_IDLE_TIMEOUT_MS, () => request.destroy(new Error('Python 语音服务连续 120 分钟没有返回数据')));
    request.end(payload);
  });
}

/**
 * #340: 批量语音里单个场景的合成失败按统一重试策略处理——网络/超时/5xx 类错误指数退避重试
 * （M2V_RETRY_MAX 上限内），业务 4xx 与校验错误立即上抛；达上限抛出带「已自动重试 N 次」的
 * 明确错误，由外层把 job 落 failed。每次退避前确认本 run 仍持有任务，被接管/结束后不再消耗服务。
 */
async function synthesisWithRetry(service: string, text: string, voiceId: string, speed: number, scopes: unknown[], pause: number, jobId: string, projectId: string, engine?: SynthesisEngine): Promise<SynthesisResult> {
  const policy = defaultRetryPolicy();
  const costRef = engineCostRef(engine);
  for (let attempt = 1; ; attempt += 1) {
    // #347 预算准入在任何上游请求之前；402/409 原样上抛、不进重试循环。
    const { callId } = await assertBudgetAllows({ projectId, provider: costRef.provider, model: costRef.model, stage: 'voice', taskId: jobId, attempt });
    let result: SynthesisResult | undefined;
    let transportError: unknown;
    try { result = await requestSynthesis(service, text, voiceId, speed, scopes, pause, engine ? { engine } : {}); }
    catch (error) { transportError = error; }
    if (transportError === undefined && result!.ok && result!.audioPath) {
      await finalizeCall(callId, { outcome: 'ok', tokenIn: result!.usage?.prompt_tokens ?? null, tokenOut: result!.usage?.completion_tokens ?? null }).catch(warn => console.warn('[cost-ledger] finalize failed:', warn));
      return result!;
    }
    const failure = transportError !== undefined
      ? { message: transportError instanceof Error ? transportError.message : String(transportError) }
      : { status: result!.status, message: result!.detail ?? result!.error ?? '' };
    if (!isRetryableError(failure)) {
      await finalizeCall(callId, { outcome: 'failed' }).catch(warn => console.warn('[cost-ledger] finalize failed:', warn));
      if (transportError !== undefined) throw transportError;
      throw new Error(failure.message || '场景语音生成失败');
    }
    if (attempt >= policy.maxAttempts) {
      await finalizeCall(callId, { outcome: 'failed' }).catch(warn => console.warn('[cost-ledger] finalize failed:', warn));
      const base = failure.message || (transportError instanceof Error ? transportError.message : '语音生成失败');
      throw new Error(`${base}（网络类错误已自动重试 ${attempt} 次仍失败，请确认本地 Python 语音服务状态后重新生成）`);
    }
    await finalizeCall(callId, { outcome: 'retried' }).catch(warn => console.warn('[cost-ledger] finalize failed:', warn));
    await assertRunActive(jobId);
    await new Promise(resolveSleep => setTimeout(resolveSleep, backoffMs(attempt, policy)));
  }
}

/** #347：合成引擎 → 账本 provider/model（本地 f5 走本机规则 estimated=0；mimo 按单价表+usage）。 */
function engineCostRef(engine?: SynthesisEngine): { provider: string; model: string } {
  return engine?.provider === 'mimo' ? { provider: 'mimo', model: engine.model } : { provider: 'f5', model: 'f5-local' };
}

/**
 * #304: synthesis may take 30 minutes per scene and alignment 20, but the job used to be written
 * only between scenes. After 15 silent minutes recovery failed the job and unlocked the project
 * while this handler kept writing audio, racing with edits or a new run. A heartbeat now keeps a
 * live job fresh, and every write checks that recovery has not ended this run.
 */
class RunEndedError extends Error {
  constructor() {
    super('语音生成任务已被恢复流程结束（长时间没有进展），本次结果未写入；请重新生成语音');
    this.name = 'RunEndedError';
  }
}

async function assertRunActive(jobId: string) {
  const job = await db.job.findUnique({ where: { id: jobId }, select: { status: true } });
  // #339: `pausing` means "finish the current scene, then pause at the next boundary";
  // the writes from this run still belong to it. Only paused/cancelling/terminal end it.
  if (!job || (job.status !== 'running' && job.status !== 'pausing')) throw new RunEndedError();
}

/**
 * #339: cooperative pause checkpoint, called at every batch/scene boundary.
 * The pause API only writes `pausing`; here the executor lands the real `paused`
 * with a progress snapshot and waits for `resume` (1s poll). Paused jobs are
 * treated as active by recovery, and no heartbeat is written while paused, so a
 * long pause can never be mistaken for a dead run.
 */
async function pauseCheckpoint(jobId: string, snapshot: { batchIndex: number; batchCount: number; completedScenes: number; totalScenes: number }) {
  const state = await db.job.findUnique({ where: { id: jobId }, select: { status: true } });
  if (state?.status === 'running') return;
  if (state?.status !== 'pausing') throw new RunEndedError();
  const percent = snapshot.totalScenes > 0 ? Math.min(90, Math.round((snapshot.completedScenes / snapshot.totalScenes) * 90)) : 0;
  const paused = await db.job.updateMany({
    where: { id: jobId, status: 'pausing' },
    data: {
      status: 'paused',
      progress: JSON.stringify({
        message: `已暂停（${snapshot.completedScenes}/${snapshot.totalScenes} 个场景已完成）`,
        ...snapshot,
        percent,
        pausedAt: new Date().toISOString(),
      }),
    },
  });
  if (!paused.count) {
    const latest = await db.job.findUnique({ where: { id: jobId }, select: { status: true } });
    if (latest?.status === 'running') return;
    throw new RunEndedError();
  }
  for (;;) {
    await new Promise(resolve => setTimeout(resolve, 1_000));
    const current = await db.job.findUnique({ where: { id: jobId }, select: { status: true } });
    if (!current) throw new RunEndedError();
    if (current.status === 'running') return;
    if (current.status !== 'paused') throw new RunEndedError();
  }
}

function startJobHeartbeat(jobId: string) {
  const timer = setInterval(() => {
    void db.job.updateMany({ where: { id: jobId, status: 'running' }, data: { updatedAt: new Date() } })
      .catch(error => console.warn('[voice] job heartbeat failed:', error));
  }, 60_000);
  timer.unref?.();
  return () => clearInterval(timer);
}

type AudioPatch = {
  /** Narration this audio was synthesized from; skip if the scene text changed meanwhile. */
  narration: string;
  /** Audio asset this patch was computed from; skip stale background alignment results. */
  audioSrc?: string;
  /** Fresh audio invalidates hand-timed captions. */
  resetCaptions?: boolean;
  audio: {
    audioSrc?: string;
    audioKey?: string;
    audioDuration?: number;
    duration?: number;
    wordTimings?: { text: string; start: number; end: number }[];
    pronunciationWarnings?: string[];
  };
};

/**
 * Persist per-scene audio fields onto the *current* storyboard rather than
 * writing back the snapshot captured when synthesis began. Synthesis runs for
 * minutes, so rewriting the old snapshot silently reverted edits made meanwhile
 * (caption colours, title tweaks) even though the client had already saved them.
 * Compare-and-swap on `revision` keeps a concurrent editor save intact.
 */
async function mergeSceneAudio(projectId: string, patches: Map<string, AudioPatch>, options: { status?: string; jobId?: string } = {}) {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const current = await db.project.findUnique({ where: { id: projectId }, select: { storyboardJson: true, revision: true } });
    if (!current?.storyboardJson) return null;
    const board = StoryboardSchema.parse(JSON.parse(current.storyboardJson));
    let appliedPatch = false;
    for (const scene of board.scenes) {
      const patch = patches.get(scene.id);
      if (!patch || scene.narration !== patch.narration || (patch.audioSrc !== undefined && scene.audioSrc !== patch.audioSrc)) continue;
      if (patch.resetCaptions) scene.subtitleCues = undefined;
      Object.assign(scene, patch.audio);
      appliedPatch = true;
    }
    if (patches.size > 0 && !appliedPatch) return null;
    // The run check and the storyboard write share one SQLite transaction, so recovery cannot
    // end the job between them.
    const updated = await db.$transaction(async tx => {
      if (options.jobId && !(await tx.job.count({ where: { id: options.jobId, status: { in: ['running', 'pausing'] } } }))) throw new RunEndedError();
      return tx.project.updateMany({
        where: { id: projectId, revision: current.revision },
        data: { revision: { increment: 1 }, storyboardJson: JSON.stringify(board), ...(options.status ? { status: options.status } : {}) },
      });
    });
    if (updated.count) return board;
  }
  throw new Error('分镜在语音生成期间被其他窗口修改，请重试');
}

type AlignmentResult = { words: WordTiming[]; toneChecks: PronunciationToneCheck[]; toneWarnings: string[] };

async function alignNarration(
  service: string,
  audioPath: string,
  narration: string,
  artifacts: { synthesisText?: string; toneReadings?: string[] } = {},
): Promise<AlignmentResult> {
  const bytes = await readFile(audioPath);
  const form = new FormData();
  form.set('file', new Blob([bytes], { type: 'audio/wav' }), 'narration.wav');
  // 音频里念的是合成文本（可能含同音替字），对齐必须用同一段文本；字幕随后再映射回原文。
  const text = artifacts.synthesisText ?? narration;
  form.set('text', text);
  form.set('language', /[\u3400-\u9fff]/.test(text) ? 'zh' : 'en');
  if (artifacts.synthesisText) form.set('synthesis_text', artifacts.synthesisText);
  if (artifacts.toneReadings?.length) form.set('tone_readings', JSON.stringify(artifacts.toneReadings));
  const response = await fetch(`${service.replace(/\/$/, '')}/align`, { method: 'POST', body: form, signal: AbortSignal.timeout(20 * 60 * 1000) });
  const result = await response.json() as { words?: WordTiming[]; toneChecks?: unknown; toneWarnings?: unknown; detail?: string; error?: string };
  if (!response.ok || !result.words?.length) throw new Error(result.detail ?? result.error ?? '旁白时间对齐失败');
  if (result.words.some(word => /<\s*unk\s*>/i.test(word.text) || !Number.isFinite(word.start) || !Number.isFinite(word.end) || word.start < 0 || word.end <= word.start)) {
    throw new Error('对齐模型返回了无效词语时间，已改用逐句字幕');
  }
  return { words: result.words, toneChecks: normalizeToneChecks(result.toneChecks), toneWarnings: stringList(result.toneWarnings) };
}

/** Aligns scenes that were synthesized before a run failed; never touches the job or project status. */
async function alignAfterFailure(projectId: string, service: string, pending: PendingAlignment[]) {
  for (const item of pending) {
    try {
      const aligned = await alignNarration(service, item.audioPath, item.narration, {
        synthesisText: item.synthesisText,
        toneReadings: toneReadingsFor(item.synthesisText, item.replacements, item.readings),
      });
      const wordTimings = item.synthesisText
        ? mapWordTimingsToOriginal(aligned.words, item.synthesisText, item.replacements, item.narration)
        : aligned.words;
      const warnings = mergePronunciationWarnings(item.warnings, aligned.toneWarnings);
      await mergeSceneAudio(projectId, new Map([[item.sceneId, {
        narration: item.narration,
        audioSrc: item.audioSrc,
        audio: { wordTimings, ...(warnings.length ? { pronunciationWarnings: warnings } : {}) },
      }]]));
    } catch (error) {
      console.warn(`[caption-align] after failure ${item.sceneId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

/**
 * #336: 高风险声调 mismatch 时用 fallback=1 再合成一次（每个场景每次生成最多一次）。
 * 新音频立即写回场景（wordTimings 先清空），随后由调用方重新对齐并写回逐词时间。
 */
async function synthesizeFallback(input: {
  projectId: string;
  jobId: string;
  service: string;
  publicAudio: string;
  cacheDir: string;
  pending: PendingAlignment;
}): Promise<{ synthesisText?: string; replacements: PronunciationReplacement[]; readings?: string[]; warnings: string[] }> {
  const { pending } = input;
  // #347 挂账：兜底重合成同样先准入后调用（402/409 原样上抛）。
  const costRef = engineCostRef(pending.engine);
  const { callId } = await assertBudgetAllows({ projectId: input.projectId, provider: costRef.provider, model: costRef.model, stage: 'voice', taskId: input.jobId });
  let result: SynthesisResult;
  try {
    result = await requestSynthesis(input.service, pending.narration, pending.voiceId, pending.speed, pending.scopes, pending.pause, { fallback: true, ...(pending.engine ? { engine: pending.engine } : {}) });
  } catch (error) {
    await finalizeCall(callId, { outcome: 'failed' }).catch(warn => console.warn('[cost-ledger] finalize failed:', warn));
    throw error;
  }
  if (!result.ok || !result.audioPath) {
    await finalizeCall(callId, { outcome: 'failed' }).catch(warn => console.warn('[cost-ledger] finalize failed:', warn));
    throw new Error(result.detail ?? result.error ?? '读音兜底重合成失败');
  }
  await finalizeCall(callId, { outcome: 'ok', tokenIn: result.usage?.prompt_tokens ?? null, tokenOut: result.usage?.completion_tokens ?? null }).catch(warn => console.warn('[cost-ledger] finalize failed:', warn));
  const meta = normalizeSynthesisArtifacts({
    narration: pending.narration,
    synthesisText: result.synthesisText,
    replacements: result.replacements,
    readings: result.readings,
    strategyVersion: result.strategyVersion,
  });
  const warnings = mergePronunciationWarnings(result.warnings, stringList(result.toneWarnings), toneWarningMessages(normalizeToneChecks(result.toneChecks)), meta.warnings);
  const nextWarnings = mergePronunciationWarnings(pending.warnings, warnings);
  const filename = `${input.projectId}-${pending.sceneId}-fallback-${Date.now()}.wav`;
  const publicPath = join(input.publicAudio, filename);
  await copyFile(result.audioPath, publicPath);
  const duration = result.duration && result.duration > 0 ? result.duration : undefined;
  const sceneDuration = duration ? Math.max(3, duration + 0.5) : undefined;
  if (duration) await db.scene.update({ where: { id: pending.sceneId }, data: { audioPath: `audio/${filename}`, duration: sceneDuration } });
  const audioKey = buildPronunciationAudioKey(pending.cacheInput, {
    synthesisText: meta.synthesisText,
    replacements: meta.replacements,
    readings: meta.readings,
    strategyVersion: meta.strategyVersion,
    fallback: true,
  });
  const merged = await mergeSceneAudio(input.projectId, new Map([[pending.sceneId, {
    narration: pending.narration,
    audioSrc: pending.audioSrc,
    resetCaptions: true,
    audio: {
      audioSrc: `audio/${filename}`,
      audioKey,
      ...(duration ? { audioDuration: duration } : {}),
      ...(sceneDuration ? { duration: sceneDuration } : {}),
      wordTimings: undefined,
      pronunciationWarnings: nextWarnings,
    },
  }]]), { jobId: input.jobId });
  if (!merged) throw new Error('场景内容已变化，已舍弃兜底重合成结果');
  pending.audioPath = publicPath;
  pending.audioSrc = `audio/${filename}`;
  pending.synthesisText = meta.synthesisText;
  pending.replacements = meta.replacements;
  pending.readings = meta.readings;
  pending.warnings = nextWarnings;
  // sidecar 只是对齐元数据缓存，写失败不影响本次音频结果。
  await writeCachedPronunciation(input.cacheDir, pending.sceneId, {
    version: PRONUNCIATION_CACHE_VERSION,
    inputHash: pending.cacheInput.inputHash,
    synthesisText: meta.synthesisText,
    replacements: meta.replacements,
    readings: meta.readings,
    strategyVersion: meta.strategyVersion,
    fallback: true,
  }).catch(error => console.warn(`[pronunciation] write cache ${pending.sceneId}: ${error instanceof Error ? error.message : String(error)}`));
  return { synthesisText: meta.synthesisText, replacements: meta.replacements, readings: meta.readings, warnings: nextWarnings };
}

/**
 * #339 fix: last-safe-point finalization for the alignment phase (QA defect).
 * `COMPLETION_WRITABLE_STATUSES` includes `pausing` so a pause requested after the
 * last synthesis boundary lands completed (never stranded in pausing).
 */
async function finishCaptionAlignment(input: {
  projectId: string;
  jobId: string;
  service: string;
  pending: PendingAlignment[];
  sceneCount: number;
  batchCount: number;
  publicAudio: string;
  cacheDir: string;
}) {
  let alignedScenes = 0;
  let failedScenes = 0;
  let skippedScenes = 0;
  /** 有 mismatch/unknown 声调结论的场景数，用于项目级汇总（不虚报纠音成功）。 */
  const toneUnconfirmed = new Set<string>();
  let current: PendingAlignment | undefined;
  const updateProgress = async () => {
    const done = alignedScenes + failedScenes + skippedScenes;
    const percent = 90 + Math.floor((done / input.pending.length) * 9);
    await db.job.updateMany({
      // #339 fix: during the alignment phase a pause request may arrive after the last
      // synthesis safe point. Keep progress visible instead of freezing the job.
      where: { id: input.jobId, status: { in: [...COMPLETION_WRITABLE_STATUSES] } },
      data: {
        stage: 'aligning_captions',
        sceneId: current?.sceneId ?? null,
        progress: JSON.stringify({
          message: current
            ? `语音已生成，正在后台对齐「${current.title}」的逐词字幕 (${done}/${input.pending.length})`
            : `语音已生成，正在后台对齐逐词字幕 (${done}/${input.pending.length})`,
          batchIndex: input.batchCount,
          batchCount: input.batchCount,
          completedScenes: input.sceneCount,
          totalScenes: input.sceneCount,
          alignedScenes,
          alignmentFailures: failedScenes,
          alignmentSkipped: skippedScenes,
          pronunciationUnconfirmed: toneUnconfirmed.size,
          totalAlignments: input.pending.length,
          percent,
        }),
      },
    });
  };

  let heartbeatBusy = false;
  let heartbeatPromise: Promise<void> = Promise.resolve();
  const heartbeat = setInterval(() => {
    if (heartbeatBusy) return;
    heartbeatBusy = true;
    heartbeatPromise = updateProgress()
      .catch(error => console.warn('[caption-align] progress heartbeat failed:', error))
      .finally(() => { heartbeatBusy = false; });
  }, 60_000);

  try {
    await updateProgress();
    for (const pending of input.pending) {
      current = pending;
      await updateProgress();
      try {
        const aligned = await alignNarration(input.service, pending.audioPath, pending.narration, {
          synthesisText: pending.synthesisText,
          toneReadings: toneReadingsFor(pending.synthesisText, pending.replacements, pending.readings),
        });
        let alignedWords: WordTiming[] | undefined = aligned.words;
        let toneChecks = aligned.toneChecks;
        let toneWarnings = [...aligned.toneWarnings];

        if (shouldRetryWithFallback(toneChecks, pending.fallbackAttempted)) {
          pending.fallbackAttempted = true;
          let fallbackAudioApplied = false;
          try {
            const fallback = await synthesizeFallback({
              projectId: input.projectId,
              jobId: input.jobId,
              service: input.service,
              publicAudio: input.publicAudio,
              cacheDir: input.cacheDir,
              pending,
            });
            fallbackAudioApplied = true;
            // 新音频必须重新对齐；重新对齐失败时保留估算字幕，不沿用旧音频的时间。
            alignedWords = undefined;
            const reAligned = await alignNarration(input.service, pending.audioPath, pending.narration, {
              synthesisText: fallback.synthesisText,
              toneReadings: toneReadingsFor(fallback.synthesisText, fallback.replacements, fallback.readings),
            });
            alignedWords = reAligned.words;
            toneChecks = reAligned.toneChecks;
            toneWarnings = mergePronunciationWarnings(toneWarnings, reAligned.toneWarnings);
            pending.warnings = fallback.warnings;
          } catch (fallbackError) {
            if (fallbackError instanceof RunEndedError) throw fallbackError;
            const detail = fallbackError instanceof Error ? fallbackError.message : String(fallbackError);
            toneWarnings = mergePronunciationWarnings(toneWarnings, [`读音兜底重合成未成功，已保留可用音频（${detail}）`]);
            if (fallbackAudioApplied) alignedWords = undefined;
            console.warn(`[pronunciation] fallback ${pending.sceneId}: ${detail}`);
          }
        }

        let wordTimings: WordTiming[] | undefined;
        let mappingFailed = false;
        if (alignedWords?.length) {
          try {
            wordTimings = pending.synthesisText
              ? mapWordTimingsToOriginal(alignedWords, pending.synthesisText, pending.replacements, pending.narration)
              : alignedWords;
          } catch (mappingError) {
            mappingFailed = true;
            const detail = mappingError instanceof Error ? mappingError.message : String(mappingError);
            pending.warnings = mergePronunciationWarnings(pending.warnings, [`逐词字幕映射失败，已保留估算字幕（${detail}）`]);
          }
        }
        const warnings = mergePronunciationWarnings(pending.warnings, toneWarnings, toneWarningMessages(toneChecks));
        const merged = await mergeSceneAudio(input.projectId, new Map([[
          pending.sceneId,
          {
            narration: pending.narration,
            audioSrc: pending.audioSrc,
            audio: { wordTimings, ...(warnings.length ? { pronunciationWarnings: warnings } : {}) },
          },
        ]]), { jobId: input.jobId });
        if (!merged) skippedScenes += 1;
        else if (mappingFailed) failedScenes += 1;
        else alignedScenes += 1;
        if (toneChecks.some(check => check.verdict !== 'ok')) toneUnconfirmed.add(pending.sceneId);
      } catch (error) {
        if (error instanceof RunEndedError) throw error;
        failedScenes += 1;
        console.warn(`[caption-align] ${pending.sceneId}: ${error instanceof Error ? error.message : String(error)}`);
      }
      current = undefined;
      await updateProgress();
    }

    clearInterval(heartbeat);
    await heartbeatPromise;
    await mergeSceneAudio(input.projectId, new Map(), { status: 'awaiting_review', jobId: input.jobId });
    const message = [
      `语音已生成；${alignedScenes} 个场景完成逐词对齐`,
      failedScenes ? `${failedScenes} 个场景对齐失败并保留估算字幕时间` : '',
      skippedScenes ? `${skippedScenes} 个场景内容已变化，舍弃过期对齐结果` : '',
      toneUnconfirmed.size ? `${toneUnconfirmed.size} 个场景读音检测未确认（已保留可用音频）` : '',
    ].filter(Boolean).join('；');
    await db.job.updateMany({
      // #339 fix: aligning is the final phase (no synthesis left to pause). A `pausing`
      // request that arrived after the last safe point lands here; finish the job exactly
      // like the render worker's finishJob (running/pausing) instead of stranding it.
      where: { id: input.jobId, status: { in: [...COMPLETION_WRITABLE_STATUSES] } },
      data: {
        status: 'completed',
        stage: 'awaiting_review',
        sceneId: null,
        progress: JSON.stringify({
          message,
          batchIndex: input.batchCount,
          batchCount: input.batchCount,
          completedScenes: input.sceneCount,
          totalScenes: input.sceneCount,
          alignedScenes,
          alignmentFailures: failedScenes,
          alignmentSkipped: skippedScenes,
          pronunciationUnconfirmed: toneUnconfirmed.size,
          totalAlignments: input.pending.length,
          percent: 100,
        }),
      },
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    console.error('[caption-align] background task failed:', detail);
    // Recovery already closed this run and released the project; another run may own it now.
    if (error instanceof RunEndedError) return;
    await db.project.update({ where: { id: input.projectId }, data: { status: 'awaiting_review' } }).catch(() => undefined);
    await db.job.update({
      where: { id: input.jobId },
      data: { status: 'failed', stage: 'aligning_captions', sceneId: null, error: `语音已生成，但后台字幕对齐任务中断：${detail}` },
    }).catch(updateError => console.error('[caption-align] failed to close background job:', updateError));
  } finally {
    clearInterval(heartbeat);
  }
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params; const lock = await getProjectLock(id); if (!lock.exists) return NextResponse.json({ error: '项目不存在' }, { status: 404 }); if (lock.locked) return projectLockedResponse(lock.reason); const project = await db.project.findUnique({ where: { id } });
  let speed = 1;
  // #302: a retry without an explicit speed reuses the speed saved for this project below.
  let speedFromSettings = false;
  let forceRegenerate = false;
  let sceneId: string | undefined;
  try {
    const body = await request.json() as { speed?: unknown; force?: unknown; sceneId?: unknown };
    if (body.speed === undefined) speedFromSettings = true;
    else if (typeof body.speed === 'number' && Number.isFinite(body.speed) && body.speed >= 0.5 && body.speed <= 3) speed = body.speed;
    else return NextResponse.json({ error: '语速需在 0.5× 到 3× 之间' }, { status: 400 });
    if (typeof body.sceneId === 'string' && body.sceneId.trim()) sceneId = body.sceneId.trim();
    // #310: an explicit single-scene regeneration always synthesizes; the audio-key cache only
    // serves bulk generation, where unchanged scenes should be skipped.
    forceRegenerate = body.force === true || sceneId !== undefined;
  } catch { /* Older clients may omit the optional speed body. */ }
  if (!project?.storyboardJson) return NextResponse.json({ error: '请先生成并保存故事板' }, { status: 400 });
  // #342：素材启动点拦截（只读链式检查；assets 开闸在语音生成完成点）。
  const assetsGate = await checkReviewBlock(id);
  if (assetsGate.hang) return NextResponse.json({ error: `审核节点「${assetsGate.state.kind ?? '素材'}」待批准，语音生成已暂停`, code: 'review_pending', review: assetsGate.state }, { status: 409 });
  let voiceId = project.voiceId;
  if (!voiceId) {
    try {
      const generalVoice = JSON.parse(await readFile(resolve(process.cwd(), '../..', 'data', 'settings', 'general-voice.json'), 'utf8')) as { voiceId?: string };
      voiceId = generalVoice.voiceId ?? null;
    } catch { /* No general voice has been configured yet. */ }
  }
  if (!voiceId) return NextResponse.json({ error: '请先在“通用设置”中配置通用声音，或为当前项目上传声音档案' }, { status: 400 });
  const storyboard = StoryboardSchema.parse(JSON.parse(project.storyboardJson)); const publicAudio = resolve(process.cwd(), 'public/audio'); await mkdir(publicAudio, { recursive: true });
  const targetScenes = sceneId ? storyboard.scenes.filter(scene => scene.id === sceneId) : storyboard.scenes;
  if (sceneId && targetScenes.length === 0) return NextResponse.json({ error: '场景不存在' }, { status: 404 });
  const settingsPath = resolve(process.cwd(), '../..', 'data', 'projects', id, 'voice-settings.json');
  let voiceSettings: { speed?: number; generatedSpeed?: number } = {};
  try { voiceSettings = JSON.parse(await readFile(settingsPath, 'utf8')); } catch { /* First synthesis uses the selected speed. */ }
  if (speedFromSettings) {
    const saved = voiceSettings.generatedSpeed ?? voiceSettings.speed;
    if (typeof saved === 'number' && Number.isFinite(saved) && saved >= 0.5 && saved <= 3) speed = saved;
  }
  // #468: 任务启动时固定本轮引擎；选了在线但缺配置直接 400 明确缺项，不创建任务、不静默降级。
  let engine: SynthesisEngine;
  try { engine = await resolveSynthesisEngine(); }
  catch (error) {
    const status = error instanceof MimoSettingsError ? error.status : 400;
    return NextResponse.json({ error: error instanceof Error ? error.message : '语音克隆方案配置无效' }, { status });
  }
  const job = await db.job.create({ data: { projectId: id, kind: 'tts', status: 'running', stage: 'generating_audio' } });
  await db.project.update({ where: { id }, data: { status: 'generating_audio' } });
  const batchSize = 3;
  const batchCount = Math.ceil(targetScenes.length / batchSize);
  let completedScenes = 0;
  const reportProgress = async (batchIndex: number, currentScene?: string) => {
    const message = currentScene
      ? `第 ${batchIndex}/${batchCount} 批：正在生成「${currentScene}」(${completedScenes}/${targetScenes.length})`
      : `第 ${batchIndex}/${batchCount} 批已完成 (${completedScenes}/${targetScenes.length} 个场景)`;
    await db.job.updateMany({ where: { id: job.id, status: 'running' }, data: { progress: JSON.stringify({ message, batchIndex, batchCount, completedScenes, totalScenes: targetScenes.length, ...(currentScene ? { currentScene } : {}) }) } });
  };
  // Windows Node may resolve localhost to ::1 while FastAPI listens on IPv4.
  const service = process.env.PYTHON_SERVICE_URL ?? 'http://127.0.0.1:8000';
  const pendingAlignments: PendingAlignment[] = [];
  const pronunciationCacheDir = resolve(process.cwd(), '../../data/projects', id, 'pronunciation-cache');
  const stopHeartbeat = startJobHeartbeat(job.id);
  try {
    const globalRules = await readPronunciationRules();
    const voiceDir = resolve(process.cwd(), '../../data/voices', voiceDirectoryName(voiceId));
    const voiceHash = createHash('sha256');
    for (const name of (await readdir(voiceDir)).sort()) voiceHash.update(await readFile(join(voiceDir, name)));
    const referenceKey = voiceHash.digest('hex');
    for (let batchStart = 0; batchStart < targetScenes.length; batchStart += batchSize) {
      const batchIndex = Math.floor(batchStart / batchSize) + 1;
      const batch = targetScenes.slice(batchStart, batchStart + batchSize);
      for (const scene of batch) {
        // #339: safe point — a pause requested during the previous scene (or before the run) lands here.
        await pauseCheckpoint(job.id, { batchIndex, batchCount, completedScenes, totalScenes: targetScenes.length });
        await reportProgress(batchIndex, scene.title ?? '未命名场景');
        // #267: a scene whose narration was cleared is deliberately silent; there is nothing to synthesize.
        if (!scene.narration.trim()) {
          completedScenes += 1;
          await reportProgress(batchIndex);
          continue;
        }
        const effectiveSpeed = scene.speechSpeed ?? speed;
        const scopes = [globalRules.filter(rule => scene.narration.includes(rule.text)), (storyboard.pronunciationRules ?? []).filter(rule => scene.narration.includes(rule.text)), scene.pronunciationOverrides ?? []];
        // #336: v3 缓存键——输入侧（策略版本/旁白/音色/语速/停顿/纠音作用域与读音）决定能否复用，
        // 实际 synthesisText/replacements 记录进 audioKey 的 artifact 段并由 sidecar 供再次对齐使用。
        // #468: engineTag 进键——在线/本地与在线模型不同的合成不共用缓存。
        // #469: 数字规范化策略版本进缓存指纹，判据与 Python normalize_numbers 一致
        // （含数字且非纯英文 → 4 即发生过转换；否则 3）→ 受影响场景旧缓存自然失效，
        // 未含数字的场景键不变、既有音频不误删。
        const inputStrategyVersion = /\d/.test(scene.narration) && (!/[㐀-鿿]/.test(scene.narration) || !/[A-Za-z]/.test(scene.narration)) ? 4 : 3;
        const cacheInput = buildPronunciationCacheInput({ text: scene.narration, voiceId, referenceKey, speed: effectiveSpeed, pause: scene.sentencePause ?? .12, scopes, engineTag: engineCacheTag(engine), strategyVersion: inputStrategyVersion });
        const cachedPronunciation = await readCachedPronunciation(pronunciationCacheDir, scene.id);
        const existing = scene.audioSrc ? resolve(process.cwd(), 'public', scene.audioSrc) : '';
        const cacheHit = Boolean(cachedPronunciation)
          && cachedPronunciation!.inputHash === cacheInput.inputHash
          && isPronunciationCacheHit(scene.audioKey, cacheInput.inputHash);
        if (existing && !forceRegenerate && cacheHit) {
          const info = await stat(existing).catch(() => null);
          if (canReuseSceneAudio({ forceRegenerate, cacheKeyMatched: cacheHit, artifact: info?.isFile() ? { exists: true, size: info.size } : null })) {
            if (!scene.wordTimings?.length || scene.wordTimings.some(word => /<\s*unk\s*>/i.test(word.text))) {
              scene.wordTimings = undefined;
              await mergeSceneAudio(id, new Map([[scene.id, { narration: scene.narration, audioSrc: scene.audioSrc!, audio: { wordTimings: undefined } }]]), { jobId: job.id });
              pendingAlignments.push({
                sceneId: scene.id, narration: scene.narration, audioPath: existing, audioSrc: scene.audioSrc!, title: scene.title ?? '未命名场景',
                voiceId, speed: effectiveSpeed, scopes, pause: scene.sentencePause ?? .12, cacheInput,
                synthesisText: cachedPronunciation!.synthesisText, replacements: cachedPronunciation!.replacements, readings: cachedPronunciation!.readings,
                warnings: scene.pronunciationWarnings, fallbackAttempted: cachedPronunciation!.fallback === true, engine,
              });
            }
            completedScenes += 1;
            await reportProgress(batchIndex);
            continue;
          }
          // 缺失或 0 字节的产物：本场景节点失效重做，不静默复用（#340）。
        }
        await db.job.updateMany({ where: { id: job.id, status: 'running' }, data: { sceneId: scene.id } });
        const result = await synthesisWithRetry(service, scene.narration, voiceId, effectiveSpeed, scopes, scene.sentencePause ?? .12, job.id, id, engine);
        await assertRunActive(job.id);
        if (!result.ok || !result.audioPath) throw new Error(result.detail ?? result.error ?? `场景 ${scene.id} 语音生成失败`);
        const artifacts = normalizeSynthesisArtifacts({
          narration: scene.narration,
          synthesisText: result.synthesisText,
          replacements: result.replacements,
          readings: result.readings,
          strategyVersion: result.strategyVersion,
        });
        const synthesisWarnings = mergePronunciationWarnings(result.warnings, stringList(result.toneWarnings), toneWarningMessages(normalizeToneChecks(result.toneChecks)), artifacts.warnings);
        scene.pronunciationWarnings = mergePronunciationWarnings(synthesisWarnings);
        scene.audioKey = buildPronunciationAudioKey(cacheInput, {
          synthesisText: artifacts.synthesisText,
          replacements: artifacts.replacements,
          readings: artifacts.readings,
          strategyVersion: artifacts.strategyVersion,
        });
        const filename = `${id}-${scene.id}-${Date.now()}.wav`; const publicPath = join(publicAudio, filename); await copyFile(result.audioPath, publicPath);
        scene.audioSrc = `audio/${filename}`; if (result.duration && result.duration > 0) { scene.audioDuration = result.duration; scene.duration = Math.max(3, result.duration + 0.5); }
        scene.wordTimings = undefined;
        await db.scene.update({ where: { id: scene.id }, data: { audioPath: `audio/${filename}`, duration: scene.duration } });
        await mergeSceneAudio(id, new Map([[scene.id, { narration: scene.narration, resetCaptions: true, audio: { audioSrc: scene.audioSrc, audioKey: scene.audioKey, audioDuration: scene.audioDuration, duration: scene.duration, wordTimings: scene.wordTimings, pronunciationWarnings: scene.pronunciationWarnings } }]]), { jobId: job.id });
        await writeCachedPronunciation(pronunciationCacheDir, scene.id, {
          version: PRONUNCIATION_CACHE_VERSION,
          inputHash: cacheInput.inputHash,
          synthesisText: artifacts.synthesisText,
          replacements: artifacts.replacements,
          readings: artifacts.readings,
          strategyVersion: artifacts.strategyVersion,
          fallback: false,
        }).catch(error => console.warn(`[pronunciation] write cache ${scene.id}: ${error instanceof Error ? error.message : String(error)}`));
        pendingAlignments.push({
          sceneId: scene.id, narration: scene.narration, audioPath: publicPath, audioSrc: scene.audioSrc!, title: scene.title ?? '未命名场景',
          voiceId, speed: effectiveSpeed, scopes, pause: scene.sentencePause ?? .12, cacheInput,
          synthesisText: artifacts.synthesisText, replacements: artifacts.replacements, readings: artifacts.readings,
          warnings: scene.pronunciationWarnings, fallbackAttempted: false, engine,
        });
        completedScenes += 1;
        await reportProgress(batchIndex);
      }
      // #339: batch boundary — also catches a pause requested during this batch's last scene.
      await pauseCheckpoint(job.id, { batchIndex, batchCount, completedScenes, totalScenes: targetScenes.length });
    }
    await writeFile(settingsPath, JSON.stringify(sceneId ? { ...voiceSettings, speed } : { ...voiceSettings, speed, generatedSpeed: speed }), 'utf8');
    const generatedScene = sceneId ? targetScenes[0] : null;
    const pronunciationNote = [...new Set(targetScenes.flatMap(scene => scene.pronunciationWarnings ?? []))].join('；');
    const generatedMessage = generatedScene ? `场景「${generatedScene.title ?? '未命名'}」语音已生成` : '逐场景语音已生成';
    if (pendingAlignments.length === 0) {
      const persisted = await mergeSceneAudio(id, new Map(), { status: 'awaiting_review', jobId: job.id });
      // #339 fix: same terminal-write rule as finishCaptionAlignment — a pause that arrived
      // after the last batch boundary must not strand the job in `pausing`.
      await db.job.updateMany({ where: { id: job.id, status: { in: [...COMPLETION_WRITABLE_STATUSES] } }, data: { status: 'completed', stage: 'awaiting_review', sceneId: null, progress: JSON.stringify({ message: `${batchCount} 批语音已生成 (${targetScenes.length}/${targetScenes.length} 个场景)`, batchIndex: batchCount, batchCount, completedScenes: targetScenes.length, totalScenes: targetScenes.length, percent: 100 }) } });
      // #342：assets 素材节点——语音生成完成即开闸（开关未启用零副作用）。
      await openReviewGate(id, 'assets', '语音生成完成，素材待人工审核');
      return NextResponse.json({ storyboard: persisted ?? storyboard, message: `${generatedMessage}${pronunciationNote ? `；${pronunciationNote}` : ''}` });
    }

    await db.job.updateMany({
      where: { id: job.id, status: 'running' },
      data: {
        stage: 'aligning_captions',
        sceneId: null,
        progress: JSON.stringify({
          message: `语音已生成，正在后台对齐逐词字幕 (0/${pendingAlignments.length})`,
          batchIndex: batchCount,
          batchCount,
          completedScenes: targetScenes.length,
          totalScenes: targetScenes.length,
          alignedScenes: 0,
          alignmentFailures: 0,
          pronunciationUnconfirmed: 0,
          totalAlignments: pendingAlignments.length,
          percent: 90,
        }),
      },
    });
    const persisted = await mergeSceneAudio(id, new Map(), { status: 'generating_audio', jobId: job.id });
    after(() => finishCaptionAlignment({ projectId: id, jobId: job.id, service, pending: pendingAlignments, sceneCount: targetScenes.length, batchCount, publicAudio, cacheDir: pronunciationCacheDir }));
    // #342：assets 素材节点——合成完成即开闸（逐词字幕对齐在后台继续，不阻塞开闸）。
    await openReviewGate(id, 'assets', '语音生成完成，素材待人工审核');
    return NextResponse.json({ storyboard: persisted ?? storyboard, message: `${generatedMessage}；逐词字幕正在后台补齐${pronunciationNote ? `；${pronunciationNote}` : ''}` });
  } catch (error) {
    if (error instanceof RunEndedError) return NextResponse.json({ error: error.message }, { status: 409 });
    // #191: scenes synthesized before the failure were saved with their word timings cleared. Align
    // them in the background anyway; the synthesis job keeps its failed status.
    if (pendingAlignments.length) after(() => alignAfterFailure(id, service, [...pendingAlignments]));
    // #347：预算拦截 402/409 原样返回（中文文案、含 spent/limit/currency，无凭证）。
    if (error instanceof BudgetExceededError) {
      const closedByBudget = await db.job.updateMany({ where: { id: job.id, status: { in: ['running', 'pausing'] } }, data: { status: 'failed', stage: 'generating_audio', error: error.message } });
      if (closedByBudget.count) await db.project.update({ where: { id }, data: { status: sceneId ? 'awaiting_review' : 'failed' } });
      return NextResponse.json(error.toResponse(), { status: error.status });
    }
    const rawMessage = error instanceof Error ? error.message : '语音生成失败';
    // FileNotFoundError contains the substring "NotFound"; don't mistake a
    // Python inference error for a network/DNS failure.
    const isConnectionError = rawMessage.trim() === 'fetch failed' || /\b(?:ECONNREFUSED|ENOTFOUND|ETIMEDOUT)\b/i.test(rawMessage);
    const message = isConnectionError
      ? `无法连接本地 Python 语音服务（${service}）：${rawMessage}。请确认 http://127.0.0.1:8000/health 可正常返回。`
      : rawMessage;
    // Only the run that still owns the job may fail it and release the project.
    // #339: `pausing` still belongs to this run (a failure before the pause boundary must
    // not leave the job stuck between pausing and paused).
    const closed = await db.job.updateMany({ where: { id: job.id, status: { in: ['running', 'pausing'] } }, data: { status: 'failed', stage: 'generating_audio', error: message } });
    if (closed.count) await db.project.update({ where: { id }, data: { status: sceneId ? 'awaiting_review' : 'failed' } });
    return NextResponse.json({ error: message, completedScenes: storyboard.scenes.filter(s => s.audioSrc).length }, { status: 503 });
  } finally {
    stopHeartbeat();
  }
}
