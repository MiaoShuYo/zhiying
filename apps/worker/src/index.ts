import { PrismaClient } from '@prisma/client';
import { bundle } from '@remotion/bundler';
import { renderMedia, renderStill, selectComposition, makeCancelSignal, openBrowser } from '@remotion/renderer';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { access, mkdir, mkdtemp, readdir, rm, stat, writeFile, copyFile, rename } from 'node:fs/promises';
import { cpus, freemem, tmpdir, totalmem } from 'node:os';
import { existsSync, mkdirSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import {
  RENDER_STAGES,
  RENDER_STAGE_LABELS,
  StoryboardSchema,
  VisualQaRenderEvidenceSchema,
  captionDuration,
  evaluateRender,
  resolveCaptionCues,
  resolveVisualBeatTimeline,
  sceneTransitionWindows,
  segmentFrameRange,
  segmentLabel,
  segmentPlan,
  type AudioSignature,
  type ExpectedRender,
  type RenderFailureCode,
  type RenderPlan,
  type RenderStage,
  type Storyboard,
  type VisualQaRenderEvidence,
  visualQualityAudit,
  timelineFrames,
} from '@m2v/schema';
import { probeVideoFile } from '@m2v/video/probe';
import dotenv from 'dotenv';
import { JOB_ID_PATTERN, jobLogFileName, openJobLog } from './job-log';
import { captureVisualQaPreflight, finalizeVisualQaAfterRender, visualQaChromiumOptions } from './visual-qa';
import { boundedRenderFfmpegThreads, FINAL_AUDIO_LIMITER_FILTER } from './render-ffmpeg';
import { ensureSegmentDir, pruneSegmentCache, readSegmentIndex, segmentBytes, segmentDir, segmentMetaPath, segmentVideoPath, writeSegmentMeta } from './segment-cache';
// #342：成片审核节点开闸（零 db 依赖的 store 模块，相对路径导入 web 侧共享实现）。
import { openReviewGate } from '../../web/src/lib/review-store';

const repo = resolve(process.cwd(), '../..');
dotenv.config({ path: resolve(repo, 'apps/web/.env') });
if (process.platform === 'win32') {
  // Remotion's bundled FFmpeg must be able to write intermediate frames and
  // audio files. Use the project's writable volume for this Worker only.
  const renderTemp = resolve(repo, 'data/tmp/render-worker');
  mkdirSync(renderTemp, { recursive: true });
  process.env.TEMP = renderTemp;
  process.env.TMP = renderTemp;
}
const prisma = new PrismaClient();
const outputRoot = resolve(repo, 'data/projects');
const publicRoot = resolve(repo, 'apps/web/public');
const entryPoint = resolve(repo, 'apps/worker/src/entry.tsx');
const browserExecutable = [process.env.REMOTION_BROWSER_EXECUTABLE, 'C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(path => path && existsSync(path));
let bundleLocation: string | undefined;
let busy = false;
let previousCpuSample: { idle: number; total: number } | null = null;

const execFileAsync = promisify(execFile);

/** Carries the stage and a stable code so the UI can explain what failed. */
class RenderFailure extends Error {
  constructor(readonly stage: RenderStage, readonly code: RenderFailureCode, message: string) {
    super(message);
  }
}

const describeError = (error: unknown) => {
  if (error instanceof Error) {
    const stderr = (error as Error & { stderr?: string }).stderr?.trim().split('\n').slice(-4).join(' ') ?? '';
    return stderr ? `${error.message} ${stderr}` : error.message;
  }
  return String(error);
};

/** Classifies a failure for the retry UI; the stage decides the code unless the error is specific. */
function classifyFailure(error: unknown, stage: RenderStage): { code: RenderFailureCode; message: string } {
  if (error instanceof RenderFailure) return { code: error.code, message: error.message };
  const message = describeError(error);
  if (/渲染资源未能打包|ENOENT/.test(message)) return { code: 'asset_missing', message };
  const codes: Record<string, RenderFailureCode> = { bundling: 'render_failed', rendering: 'render_failed', concatenating: 'concat_failed', encoding: 'encode_failed', validating: 'validate_failed' };
  return { code: codes[stage] ?? 'unknown', message };
}

async function encode(raw: string, final: string, signal: AbortSignal, progress: (seconds: number) => void) {
  // Async FFmpeg leaves the event loop free to update the render heartbeat.
  const run = (args: string[]) => { const child = execFileAsync('ffmpeg', args, { windowsHide: true, signal, maxBuffer: 8 * 1024 * 1024 }); child.child.stdout?.on('data', (chunk: Buffer) => { for (const match of chunk.toString().matchAll(/out_time_us=(\d+)/g)) progress(Number(match[1]) / 1e6); }); return child; };
  const { stdout } = await run(['-hide_banner', '-encoders']);
  if (/h264_qsv/.test(stdout)) {
    try { await run(['-progress', 'pipe:1', '-nostats', '-y', '-i', raw, '-c:v', 'h264_qsv', '-global_quality', '23', '-c:a', 'aac', '-af', FINAL_AUDIO_LIMITER_FILTER, '-movflags', '+faststart', final]); return; } catch (error) { if (signal.aborted) throw error; /* QSV unavailable: software fallback. */ }
  }
  await run(['-progress', 'pipe:1', '-nostats', '-y', '-i', raw, '-c:v', 'libx264', '-preset', 'medium', '-crf', '20', '-c:a', 'aac', '-af', FINAL_AUDIO_LIMITER_FILTER, '-movflags', '+faststart', final]);
}

/** Joins the cached segments; `forSeamlessAacConcatenation` makes a stream copy gapless. */
async function concatSegments(listPath: string, files: string[], raw: string, signal: AbortSignal) {
  const quote = (file: string) => {
    if (file.includes("'")) throw new Error(`片段路径包含非法字符：${file}`);
    return `file '${file.split(sep).join('/')}'`;
  };
  await writeFile(listPath, `${files.map(quote).join('\n')}\n`, 'utf8');
  await execFileAsync('ffmpeg', ['-hide_banner', '-nostats', '-y', '-f', 'concat', '-safe', '0', '-i', listPath, '-c', 'copy', '-movflags', '+faststart', raw], { windowsHide: true, signal, maxBuffer: 8 * 1024 * 1024 });
}

async function syncPublicAssets(projectId: string, assetsJson: string) {
  const assets = (JSON.parse(assetsJson || '[]') as { name: string; path: string; archived?: boolean }[]).filter(asset => !asset.archived);
  const assetDir = join(outputRoot, projectId, 'assets');
  const publicAssetDir = join(publicRoot, 'projects', projectId, 'assets');
  await mkdir(publicAssetDir, { recursive: true });
  for (const asset of assets) {
    if (!asset.name || asset.name !== asset.name.split(/[\\/]/).at(-1) || asset.name === '.' || asset.name === '..') throw new Error(`素材文件名无效：${asset.name}`);
    // #323: PPTX import writes its private copies under Python's configurable M2V_DATA_DIR, which
    // may not be this repository's data/projects. Both import paths also maintain the web-public
    // copy, so a missing private file falls back to it instead of failing the export with ENOENT.
    try {
      await copyFile(join(assetDir, asset.name), join(publicAssetDir, asset.name));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      try { await access(join(publicAssetDir, asset.name)); } catch { throw new Error(`素材文件缺失：${asset.name}`); }
    }
  }
}

type BundleStoryboard = { scenes: { audioSrc?: string; visual?: unknown }[]; brand?: { logo?: { enabled?: boolean; src?: string } } };

async function bundleHasAssets(storyboard: BundleStoryboard, projectId: string, assetsJson: string) {
  if (!bundleLocation) return false;
  const paths = storyboard.scenes.flatMap(scene => {
    const result: string[] = [];
    if (scene.audioSrc) result.push(scene.audioSrc);
    const visit = (value: unknown) => {
      if (typeof value === 'string' && value.startsWith(`projects/${projectId}/assets/`)) result.push(value);
      else if (Array.isArray(value)) value.forEach(visit);
      else if (value && typeof value === 'object') Object.values(value).forEach(visit);
    };
    visit(scene.visual);
    return result;
  });
  for (const asset of (JSON.parse(assetsJson || '[]') as { name: string; archived?: boolean }[]).filter(item => !item.archived)) paths.push(`projects/${projectId}/assets/${asset.name}`);
  // #190 / #181: the snapshot Logo is stored apart from scene media (project-owned under
  // assets/brand-logos/, or a managed brand-kits/<id>/logo.* file). A bundle built before the Logo
  // was added or replaced does not contain it, so it is part of the bundle check too.
  const logo = storyboard.brand?.logo;
  // The Logo is decorative (#182): a file missing from the public folder is reported by preflight and
  // dropped by the render route, so only a Logo that exists is required inside the bundle.
  if (logo?.enabled !== false && typeof logo?.src === 'string' && logo.src && await access(join(publicRoot, logo.src)).then(() => true, () => false)) paths.push(logo.src);
  for (const path of paths) {
    if (!/^(?:audio\/[a-zA-Z0-9_.-]+|projects\/[a-zA-Z0-9_-]+\/assets\/(?:brand-logos\/(?:[a-zA-Z0-9_-]{1,64}\/)?)?[a-zA-Z0-9_.-]+|brand-kits\/[a-zA-Z0-9_-]{1,64}\/logo\.(?:png|jpe?g|webp))$/i.test(path)) throw new Error(`渲染素材路径无效：${path}`);
    try { await access(join(bundleLocation, 'public', path)); } catch { return false; }
  }
  return true;
}

async function ensureBundle(storyboard: BundleStoryboard, projectId: string, assetsJson: string): Promise<string> {
  await syncPublicAssets(projectId, assetsJson);
  if (await bundleHasAssets(storyboard, projectId, assetsJson)) return bundleLocation!;
  const oldBundle = bundleLocation;
  bundleLocation = await bundle({ entryPoint, publicDir: publicRoot, webpackOverride: config => config });
  if (oldBundle && oldBundle !== bundleLocation) await rm(oldBundle, { recursive: true, force: true }).catch(() => {});
  if (!(await bundleHasAssets(storyboard, projectId, assetsJson))) {
    throw new Error('渲染资源未能打包：请重新生成场景语音或重新导入缺失图片');
  }
  return bundleLocation;
}

/** File identity for narration, so regenerating a voice with the same name invalidates its segment. */
async function audioSignatures(storyboard: Storyboard): Promise<Record<string, AudioSignature>> {
  const result: Record<string, AudioSignature> = {};
  for (const scene of storyboard.scenes) {
    const sources = [scene.audioSrc, ...(scene.sfxCues ?? []).map(cue => cue.assetSrc ?? `audio/sfx/${cue.cueId}.wav`)];
    for (const src of sources) {
      if (!src || result[src]) continue;
      const info = await stat(resolve(publicRoot, src)).catch(() => null);
      if (info) result[src] = { bytes: info.size, mtimeMs: info.mtimeMs };
    }
  }
  if (storyboard.bgmEnabled !== false && storyboard.bgmSrc && !result[storyboard.bgmSrc]) {
    const info = await stat(resolve(publicRoot, storyboard.bgmSrc)).catch(() => null);
    if (info) result[storyboard.bgmSrc] = { bytes: info.size, mtimeMs: info.mtimeMs };
  }
  return result;
}

/** Missing local SFX is non-fatal: record a warning and let the Remotion track skip that cue. */
function missingSfxWarnings(storyboard: Storyboard): string[] {
  if (!storyboard.soundEffects?.enabled) return [];
  const missing = new Set<string>();
  for (const scene of storyboard.scenes) for (const cue of scene.sfxCues ?? []) {
    const src = cue.assetSrc ?? `audio/sfx/${cue.cueId}.wav`;
    if (!existsSync(resolve(publicRoot, src))) missing.add(src);
  }
  return [...missing].map(src => `本地音效文件缺失：${src}；对应 cue 将静音跳过。`);
}

/** Segments from the last two finished renders stay cached so switching back is instant. */
async function keepFingerprints(projectId: string, jobId: string, plan: RenderPlan): Promise<Set<string>> {
  const keep = new Set(plan.segments.map(segment => segment.fingerprint));
  const recent = await prisma.job.findMany({ where: { projectId, kind: 'render', status: 'completed', id: { not: jobId } }, orderBy: { createdAt: 'desc' }, take: 2, select: { renderPlanJson: true } }).catch(() => []);
  for (const job of recent) {
    if (!job.renderPlanJson) continue;
    try {
      for (const segment of (JSON.parse(job.renderPlanJson) as RenderPlan).segments) keep.add(segment.fingerprint);
    } catch {
      // A plan written by an older worker is simply ignored.
    }
  }
  return keep;
}

/**
 * #319: a claim is identified by the `startedAt` written when this worker took the job (its
 * lease). Every write filters on it, so a worker that resumes after recovery failed or requeued
 * the job can no longer touch a newer attempt's heartbeat, stage, output or terminal status.
 */
const owned = (jobId: string, lease: Date, statuses: string[] = ['running']) => ({ id: jobId, status: { in: statuses }, startedAt: lease });

/**
 * #230: retries use new job ids, so their segment-cache pruning never reached the outputs of the
 * attempts they replaced. After a successful render, remove `.partial.mp4` files and unfinished
 * final MP4s that belong to this project's failed or cancelled jobs (or to jobs that no longer
 * exist). Completed exports, active jobs and this job's own output are kept.
 */
async function removeStaleOutputs(dir: string, projectId: string, jobId: string) {
  const entries = await readdir(dir).catch(() => [] as string[]);
  const candidates = entries
    .map(name => ({ name, match: /^([A-Za-z0-9_-]{1,64})(?:\.[a-z0-9]{1,16})?(\.partial)?\.mp4$/.exec(name) }))
    .filter((item): item is { name: string; match: RegExpExecArray } => Boolean(item.match) && item.match![1] !== jobId);
  if (!candidates.length) return { removed: 0, bytes: 0 };
  const ids = [...new Set(candidates.map(item => item.match[1]))];
  const jobs = await prisma.job.findMany({ where: { id: { in: ids }, projectId }, select: { id: true, status: true } });
  const status = new Map(jobs.map(job => [job.id, job.status]));
  let removed = 0;
  let bytes = 0;
  for (const { name, match } of candidates) {
    const state = status.get(match[1]);
    const stale = state === 'failed' || state === 'cancelled' || (state === undefined && Boolean(match[2]));
    if (!stale) continue;
    const file = join(dir, name);
    const size = await stat(file).then(info => info.size).catch(() => 0);
    await rm(file, { force: true }).then(() => { removed += 1; bytes += size; }).catch(() => {});
  }
  return { removed, bytes };
}

async function renderJob(jobId: string, projectId: string, lease: Date) {
  const project = await prisma.project.findUniqueOrThrow({ where: { id: projectId } });
  if (!project.storyboardJson) throw new Error('项目尚无分镜');
  const job = await prisma.job.findUniqueOrThrow({ where: { id: jobId } });
  const input = job.inputJson ? JSON.parse(job.inputJson) : { storyboard: JSON.parse(project.storyboardJson), preset: 'full' };
  const storyboard = StoryboardSchema.parse(input.storyboard);
  const preset: 'full' | 'draft' = input.preset === 'draft' ? 'draft' : 'full';
  const abort = new AbortController();
  const { cancel, cancelSignal } = makeCancelSignal();
  const check = async () => {
    const current = await prisma.job.findUnique({ where: { id: jobId }, select: { status: true, startedAt: true } });
    // #339: `pausing`/`paused` are cooperative states, not a cancel signal; the safe-point
    // checkpoint below is the only place that stops and waits. Only a lost lease, an explicit
    // cancellation or a terminal state aborts the render here.
    const cooperative = current && ['running', 'pausing', 'paused'].includes(current.status);
    if (!current || current.startedAt?.getTime() !== lease.getTime() || !cooperative) { abort.abort(); cancel(); }
  };

  const dir = join(outputRoot, projectId, 'output');
  await mkdir(dir, { recursive: true });
  const log = await openJobLog(dir, jobId);
  let stage: RenderStage = 'bundling';
  let lastTick = 0;
  // Percent stays stage-local; the UI maps each stage to a slice of the bar.
  const enterStage = async (next: RenderStage) => {
    stage = next;
    await prisma.job.updateMany({ where: owned(jobId, lease), data: { stage: next, progress: JSON.stringify({ phase: next, percent: 0, message: RENDER_STAGE_LABELS[next] }) } });
    await log.info(`阶段：${RENDER_STAGE_LABELS[next]}`);
  };
  const tick = async (percent: number) => {
    if (Date.now() - lastTick < 500) return;
    lastTick = Date.now();
    const value = Math.max(0, Math.min(100, Math.round(percent)));
    await prisma.job.updateMany({ where: owned(jobId, lease), data: { progress: JSON.stringify({ phase: stage, percent: value, message: RENDER_STAGE_LABELS[stage] }) } });
  };
  /**
   * #339: safe-point checkpoint, called at segment/stage boundaries.
   * `running` continues; `pausing` is landed as `paused` with the current progress
   * snapshot and this worker waits (same browser/composition, segment cache intact);
   * `resume` flips the job back to `running` and the loop continues where it stopped.
   */
  const ensureActive = async () => {
    for (;;) {
      const current = await prisma.job.findUnique({ where: { id: jobId }, select: { status: true, startedAt: true, progress: true } });
      if (!current || current.startedAt?.getTime() !== lease.getTime()) {
        abort.abort();
        cancel();
        throw new RenderFailure(stage, 'cancelled', '渲染任务已被恢复流程接管');
      }
      if (current.status === 'cancelling') {
        abort.abort();
        cancel();
        throw new RenderFailure(stage, 'cancelled', '已取消渲染');
      }
      if (current.status === 'running') return;
      if (current.status === 'pausing') {
        let previous: Record<string, unknown> = {};
        try { const parsed = JSON.parse(current.progress ?? '{}') as unknown; if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) previous = parsed as Record<string, unknown>; } catch {}
        const paused = await prisma.job.updateMany({
          where: owned(jobId, lease, ['pausing']),
          data: {
            status: 'paused',
            progress: JSON.stringify({
              ...previous,
              phase: previous.phase ?? stage,
              message: `${RENDER_STAGE_LABELS[stage] ?? stage}已暂停`,
              pausedAt: new Date().toISOString(),
            }),
          },
        });
        if (paused.count) await log.info('渲染已在安全点暂停');
        continue;
      }
      if (current.status === 'paused') {
        await new Promise(resolve => setTimeout(resolve, 1_000));
        continue;
      }
      // Terminal/unknown state: nothing may continue writing this job.
      abort.abort();
      cancel();
      throw new RenderFailure(stage, 'cancelled', '渲染任务已结束');
    }
  };

  const temp = await mkdtemp(join(tmpdir(), 'm2v-render-'));
  const raw = join(temp, 'raw.mp4');
  const concatList = join(temp, 'segments.txt');
  const final = join(dir, `${jobId}.mp4`);
  // The encoder writes to a file unique to this claim; only a still-valid lease publishes it.
  const partial = join(dir, `${jobId}.${lease.getTime().toString(36)}.partial.mp4`);
  const cacheDir = segmentDir(dir, preset);
  const visualQaDir = join(dir, 'visual-qa', jobId);
  const watcher = setInterval(() => void check().catch(console.error), 500);
  let width = 0;
  let height = 0;
  let visualQaPreflight: Awaited<ReturnType<typeof captureVisualQaPreflight>> | undefined;
  let visualQaFailure: string | undefined;
  let audioWarnings: string[] = [];
  try {
    await log.info('开始渲染', { projectId, preset, attempt: job.attempt });
    await enterStage('bundling');
    await ensureActive();
    const serveUrl = await ensureBundle(storyboard, projectId, project.assetsJson);
    await log.info('渲染资源已就绪');
    audioWarnings = missingSfxWarnings(storyboard);
    for (const warning of audioWarnings) await log.warn(warning);
    await ensureActive();

    await ensureSegmentDir(cacheDir);
    // `noCache` comes from the "ignore cache and re-render" retry option.
    const cached = input.noCache === true ? [] : await readSegmentIndex(cacheDir);
    if (input.noCache === true) await log.warn('已忽略片段缓存，重新渲染全部画面');
    const plan = segmentPlan({ storyboard, preset, cached, audioSignatures: await audioSignatures(storyboard) });
    await prisma.job.updateMany({ where: owned(jobId, lease), data: { renderPlanJson: JSON.stringify(plan) } });
    await log.info('渲染计划已生成', { segments: plan.segments.length, reused: plan.reusedCount, rendered: plan.renderedCount, totalSeconds: plan.totalSeconds, renderedSeconds: plan.renderedSeconds });
    for (const segment of plan.segments.filter(item => !item.reuse)) await log.info(`待渲染：${segmentLabel(segment, storyboard)}`, { frames: segment.frames, reason: segment.reason });

    const inputProps = { storyboard };
    const pending = plan.segments.filter(segment => !segment.reuse);
    const browser = await openBrowser('chrome', { browserExecutable: browserExecutable ?? null, chromiumOptions: visualQaChromiumOptions() });
    try {
      const composition = await selectComposition({ serveUrl, id: 'ExplainerVideo', inputProps, browserExecutable, puppeteerInstance: browser });
      width = composition.width;
      height = composition.height;
      try {
        // selectComposition resolves/caches component props. Select a dedicated
        // QA composition so VisualQaCapture is mounted, without enabling its
        // delayRender/console marker during the actual MP4 render.
        const qaComposition = await selectComposition({
          serveUrl,
          id: 'ExplainerVideo',
          inputProps: { ...inputProps, visualQaCapture: true },
          browserExecutable,
          puppeteerInstance: browser,
        });
        visualQaPreflight = await captureVisualQaPreflight({
          board: storyboard,
          fps: plan.fps,
          composition: qaComposition,
          serveUrl,
          browser,
          browserExecutable,
          artifactDir: visualQaDir,
          signal: abort.signal,
          audioWarnings,
          log: (message, details) => log.info(message, details),
        });
      } catch (error) {
        if (abort.signal.aborted) throw new RenderFailure(stage, 'cancelled', '已取消渲染');
        visualQaFailure = describeError(error);
        await log.warn('视觉 QA 预检未能启动；渲染继续并在报告中记录阻塞', { error: visualQaFailure });
        await mkdir(visualQaDir, { recursive: true }).catch(() => {});
        await writeFile(join(visualQaDir, 'preflight-report.json'), JSON.stringify({ version: 1, phase: 'preflight', completed: false, error: visualQaFailure, audioWarnings }, null, 2), 'utf8').catch(() => {});
      }
      if (Math.abs(composition.durationInFrames - plan.totalFrames) > 1) {
        await log.warn('时间轴与渲染计划不一致', { compositionFrames: composition.durationInFrames, planFrames: plan.totalFrames });
      }
      const scale = preset === 'draft' ? .5 : 1;
      const renderedFrames = pending.reduce((total, segment) => total + segment.frames, 0) || 1;
      let doneFrames = 0;
      await enterStage('rendering');
      for (const segment of pending) {
        await ensureActive();
        const target = segmentVideoPath(cacheDir, segment);
        // #227: a restart renders to the same fingerprint path. Drop the old sidecar first and render
        // to a temporary file that is published only after rendering succeeds, so a worker killed
        // mid-write never leaves an incomplete MP4 next to a sidecar that marks it reusable.
        const rendering = target.replace(/\.mp4$/, '.rendering.mp4');
        await rm(segmentMetaPath(cacheDir, segment), { force: true }).catch(() => {});
        await rm(rendering, { force: true }).catch(() => {});
        const label = segmentLabel(segment, storyboard);
        try {
          await renderMedia({
            composition,
            serveUrl,
            codec: 'h264',
            outputLocation: rendering,
            inputProps,
            browserExecutable,
            puppeteerInstance: browser,
            scale,
            crf: 16,
            frameRange: segmentFrameRange(segment),
            enforceAudioTrack: true,
            forSeamlessAacConcatenation: true,
            ffmpegOverride: boundedRenderFfmpegThreads,
            cancelSignal,
            onProgress: ({ progress }) => { void tick(((doneFrames + segment.frames * progress) / renderedFrames) * 100).catch(console.error); },
          });
          await rm(target, { force: true }).catch(() => {});
          await rename(rendering, target);
        } catch (error) {
          await rm(rendering, { force: true }).catch(() => {});
          throw new RenderFailure('rendering', 'render_failed', `片段「${label}」渲染失败：${describeError(error)}`);
        }
        const bytes = await segmentBytes(target);
        await writeSegmentMeta(cacheDir, segment, bytes, preset);
        doneFrames += segment.frames;
        await log.info(`片段完成：${label}`, { frames: segment.frames, bytes, fingerprint: segment.fingerprint });
        await tick((doneFrames / renderedFrames) * 100);
      }
      if (plan.reusedCount > 0) await log.info(`复用 ${plan.reusedCount} 个已缓存片段`, { reusedSeconds: plan.reusedSeconds });
    } finally {
      await browser.close({ silent: true }).catch(error => console.warn('[worker] browser close failed', error));
    }

    await ensureActive();
    await enterStage('concatenating');
    try {
      await concatSegments(concatList, plan.segments.map(segment => segmentVideoPath(cacheDir, segment)), raw, abort.signal);
    } catch (error) {
      throw new RenderFailure('concatenating', 'concat_failed', `片段拼接失败：${describeError(error)}`);
    }
    await log.info('片段拼接完成', { segments: plan.segments.length, bytes: await segmentBytes(raw) });

    await ensureActive();
    await prisma.$transaction(async tx => {
      const updated = await tx.job.updateMany({ where: owned(jobId, lease), data: { stage: 'encoding' } });
      if (!updated.count) throw new Error('渲染任务已结束或被恢复，停止写入旧状态');
      await tx.project.update({ where: { id: projectId }, data: { status: 'encoding' } });
    });
    await enterStage('encoding');
    try {
      await encode(raw, partial, abort.signal, seconds => { void tick(Math.min(99, (seconds / (plan.totalFrames / plan.fps)) * 100)).catch(console.error); });
    } catch (error) {
      throw new RenderFailure('encoding', 'encode_failed', `视频编码失败：${describeError(error)}`);
    }
    await ensureActive();
    await rename(partial, final);
    // Re-check ownership after publishing: if the lease was lost meanwhile, withdraw the file.
    if (!(await prisma.job.count({ where: owned(jobId, lease) }))) {
      await rm(final, { force: true }).catch(() => {});
      throw new RenderFailure('encoding', 'cancelled', '渲染任务已被恢复流程接管，旧进程的成片已撤回');
    }
    await log.info('成片已编码', { bytes: await segmentBytes(final) });
    await enterStage('validating');
    if (visualQaPreflight) {
      try {
        const qa = await finalizeVisualQaAfterRender({
          board: storyboard,
          fps: plan.fps,
          finalVideo: final,
          artifactDir: visualQaDir,
          plan: visualQaPreflight.plan,
          captures: visualQaPreflight.captures,
          preflightReport: visualQaPreflight.report,
          warnings: visualQaPreflight.warnings,
          audioWarnings: visualQaPreflight.audioWarnings,
        });
        await log.info('成片视觉 QA 完成', {
          findings: qa.report.findings.length,
          evidenceFrames: qa.report.evidenceFrames,
          report: join(visualQaDir, 'report.json'),
          contactSheet: join(visualQaDir, 'contact-sheet.html'),
          motionStrip: join(visualQaDir, 'motion-strip.html'),
        });
      } catch (error) {
        await log.warn('成片视觉 QA 未能完整生成', { error: describeError(error), artifactDir: visualQaDir });
        await writeFile(join(visualQaDir, 'report.json'), JSON.stringify({
          version: 1,
          phase: 'post-render',
          completed: false,
          error: describeError(error),
          preflight: visualQaPreflight.report,
          captureWarnings: visualQaPreflight.warnings,
          audioWarnings,
        }, null, 2), 'utf8').catch(() => {});
      }
    } else if (visualQaFailure) {
      await writeFile(join(visualQaDir, 'report.json'), JSON.stringify({
        version: 1,
        phase: 'post-render',
        completed: false,
        error: visualQaFailure,
        captureWarnings: [visualQaFailure],
        audioWarnings,
      }, null, 2), 'utf8').catch(() => {});
    }
    // The file is already complete; a failed probe must not turn this job red, so the
    // verdict is written when available and skipped otherwise.
    const validation = await validateRender(final, {
      width: Math.round(width * (preset === 'draft' ? .5 : 1)),
      height: Math.round(height * (preset === 'draft' ? .5 : 1)),
      duration: plan.totalFrames / plan.fps,
      requireAudio: storyboard.scenes.some(scene => scene.narration.trim().length > 0 || Boolean(scene.audioSrc)) || Boolean(storyboard.bgmEnabled !== false && storyboard.bgmSrc),
    });
    // A pause requested during visual QA/validation lands here before the terminal writes.
    await ensureActive();
    const recorded = await prisma.job.updateMany({
      where: owned(jobId, lease),
      data: { outputPath: `${jobId}.mp4`, ...(validation ? { validationJson: JSON.stringify(validation) } : {}) },
    });
    if (!recorded.count) {
      const current = await prisma.job.findUnique({ where: { id: jobId } });
      // A cancel request keeps the lease; anything else means this worker no longer owns the job.
      if (current?.status !== 'cancelling' || current.startedAt?.getTime() !== lease.getTime()) {
        await rm(final, { force: true }).catch(() => {});
        throw new RenderFailure('validating', 'cancelled', '渲染任务已被恢复流程接管，旧进程的成片已撤回');
      }
    }
    if (validation) await log.info('成片校验完成', { issues: validation.issues.length });
    await finishJob(jobId, projectId, 'completed', null, undefined, lease);
    await log.info('渲染完成');
    const terminal = await prisma.job.findUnique({ where: { id: jobId } });
    if (terminal?.status === 'cancelling' && terminal.startedAt?.getTime() === lease.getTime()) { await rm(final, { force: true }); await finishJob(jobId, projectId, 'cancelled', null, undefined, lease); await log.warn('成片已按取消请求删除'); }
    const pruned = await pruneSegmentCache(cacheDir, await keepFingerprints(projectId, jobId, plan), undefined, new Set(plan.segments.map(segment => segment.fingerprint))).catch(() => null);
    if (pruned) await log.info('片段缓存已整理', pruned);
    if (terminal?.status === 'completed' || (await prisma.job.count({ where: { id: jobId, status: 'completed' } }))) {
      const stale = await removeStaleOutputs(dir, projectId, jobId).catch(() => null);
      if (stale?.removed) await log.info('已清理此前失败或取消任务留下的视频文件', stale);
    }
  } finally {
    clearInterval(watcher);
    await rm(partial, { force: true }).catch(() => {});
    await rm(temp, { recursive: true, force: true }).catch(error => console.warn('[worker] temporary cleanup failed', error));
    await log.close();
  }
}

/** Best-effort file check; returns `null` when the probe itself fails so the job still completes. */
async function validateRender(file: string, expected: ExpectedRender) {
  try {
    const bytes = (await stat(file).catch(() => null))?.size ?? 0;
    const probed = await probeVideoFile(file);
    return evaluateRender(probed?.probe ?? null, expected, probed?.bytes ?? bytes);
  } catch (error) {
    console.warn('[worker] render validation skipped', error);
    return null;
  }
}

async function finishJob(jobId: string, projectId: string, status: 'completed' | 'failed' | 'cancelled', error: string | null, failure: { stage: RenderStage; code: RenderFailureCode } | undefined, lease: Date) {
  await prisma.$transaction(async tx => {
    const updated = await tx.job.updateMany({
      // #339: a failure during `pausing` is still this worker's failure; land it as failed
      // instead of leaving the job stuck between pausing and paused.
      where: owned(jobId, lease, status === 'cancelled' ? ['cancelling', 'running'] : ['running', 'pausing']),
      data: {
        status,
        stage: status,
        error,
        progress: JSON.stringify({ phase: status, percent: status === 'completed' ? 100 : undefined }),
        ...(failure ? { failedStage: failure.stage, failureCode: failure.code } : {}),
      },
    });
    if (updated.count) await tx.project.update({ where: { id: projectId }, data: { status: status === 'cancelled' ? 'awaiting_review' : status } });
  });
  // #342：final 成片节点——渲染完成即开闸（开关未启用零副作用），交付/导出在批准前被拦。
  // 开闸失败只告警：已渲染完成的任务不能因审核文件写入失败而回滚。
  if (status === 'completed') {
    try {
      await openReviewGate(projectId, 'final', '渲染完成，成片待人工审核');
    } catch (gateError) {
      console.warn('[review-gate] 成片节点开闸失败', gateError);
    }
  }
}

const isRenderStage = (value: string | null | undefined): value is RenderStage => Boolean(value) && (RENDER_STAGES as readonly string[]).includes(value as string);

async function poll() {
  if (busy) return;
  busy = true;
  try {
    const job = await prisma.job.findFirst({ where: { kind: 'render', status: 'queued' }, orderBy: { createdAt: 'asc' } });
    if (!job) return;
    const lease = new Date();
    const claimed = await prisma.$transaction(async tx => {
      const result = await tx.job.updateMany({
        where: { id: job.id, status: 'queued' },
        data: {
          status: 'running',
          stage: 'bundling',
          // Attempt is assigned once when the job is created (retries pass previous + 1);
          // bumping it here as well made a single retry count as two.
          attempt: job.attempt > 0 ? job.attempt : 1,
          error: null,
          failedStage: null,
          failureCode: null,
          startedAt: lease,
          logPath: JOB_ID_PATTERN.test(job.id) ? jobLogFileName(job.id) : null,
        },
      });
      if (result.count) await tx.project.update({ where: { id: job.projectId }, data: { status: 'rendering' } });
      return result.count;
    });
    if (!claimed) return;
    const heartbeat = setInterval(() => {
      // #339: no heartbeat while `paused` (recovery treats it as active); resume re-enables it.
      void prisma.job.updateMany({ where: owned(job.id, lease, ['running', 'cancelling', 'pausing']), data: { updatedAt: new Date() } }).catch(error => console.error('[worker] heartbeat failed', error));
    }, 15_000);
    try { await renderJob(job.id, job.projectId, lease); }
    catch (error) {
      const latest = await prisma.job.findUnique({ where: { id: job.id } });
      const cancelled = latest?.status === 'cancelling' && latest.startedAt?.getTime() === lease.getTime();
      const stage = isRenderStage(latest?.stage) ? latest.stage : 'bundling';
      const failure = cancelled ? { code: 'cancelled' as RenderFailureCode, message: '已取消渲染' } : classifyFailure(error, stage);
      await finishJob(job.id, job.projectId, cancelled ? 'cancelled' : 'failed', cancelled ? null : `阶段 ${RENDER_STAGE_LABELS[stage] ?? stage}：${failure.message}`, { stage, code: failure.code }, lease);
      console.error(`[worker] job ${job.id}: ${failure.message}`);
    } finally { clearInterval(heartbeat); }
  } finally { busy = false; }
}

console.log('[worker] polling local SQLite render queue');
setInterval(() => void poll().catch((error) => console.error('[worker] poll failed', error)), 2500);
void poll();

// The estimate panel needs to know which encoder a render will actually use.
let encoder: 'qsv' | 'x264' | null = null;
async function detectEncoder() {
  try {
    const { stdout } = await execFileAsync('ffmpeg', ['-hide_banner', '-encoders'], { windowsHide: true, maxBuffer: 4 * 1024 * 1024 });
    if (!/h264_qsv/.test(stdout)) { encoder = 'x264'; return; }
    // #229: a QSV-enabled build may have no usable Intel device; only a real short encode proves
    // that renders will actually use the hardware encoder.
    try {
      await execFileAsync('ffmpeg', ['-hide_banner', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=256x256:d=0.2:r=25', '-frames:v', '5', '-c:v', 'h264_qsv', '-f', 'null', '-'], { windowsHide: true, timeout: 20_000, maxBuffer: 4 * 1024 * 1024 });
      encoder = 'qsv';
    } catch { encoder = 'x264'; }
  } catch { encoder = 'x264'; }
}
async function heartbeat() {
  await mkdir(resolve(repo, 'data'), { recursive: true });
  const cpuTimes = cpus().reduce((sum, cpu) => ({ idle: sum.idle + cpu.times.idle, total: sum.total + Object.values(cpu.times).reduce((all, value) => all + value, 0) }), { idle: 0, total: 0 });
  const cpuPercent = previousCpuSample && cpuTimes.total > previousCpuSample.total
    ? Math.max(0, Math.min(100, Math.round((1 - (cpuTimes.idle - previousCpuSample.idle) / (cpuTimes.total - previousCpuSample.total)) * 100)))
    : null;
  previousCpuSample = cpuTimes;
  await writeFile(resolve(repo, 'data/worker-heartbeat.json'), JSON.stringify({
    pid: process.pid, time: Date.now(), busy, encoder,
    resources: { cpuPercent, memoryAvailableBytes: freemem(), memoryTotalBytes: totalmem(), workerRssBytes: process.memoryUsage().rss },
  }));
}
void detectEncoder().then(heartbeat);
setInterval(() => void heartbeat().catch(console.error), 5000);
