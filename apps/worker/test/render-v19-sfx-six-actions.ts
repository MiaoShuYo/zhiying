import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { bundle } from '@remotion/bundler';
import { renderMedia, renderStill, selectComposition } from '@remotion/renderer';
import { SceneSchema, StoryboardSchema, resolveVisualBeatTimeline, type Scene, type Storyboard } from '@m2v/schema';
import { sfxCueRegistry, resolveSfxCueStartFrame } from '../../../packages/video/src/sfx';
import { FINAL_AUDIO_LIMITER_FILTER } from '../src/render-ffmpeg';

type CueId = keyof typeof sfxCueRegistry;
type Action = 'bar-grow' | 'focus-dim' | 'highlight' | 'reveal' | 'group-expand' | 'number-count';
const repo = process.cwd();
const root = resolve(repo, 'docs', 'outputs', 'V1.9.0', 'sfx-six-actions');
const shots = resolve(repo, 'docs', 'screenshots', 'v1.9.0', 'sfx-six-actions');
const requireWeb = createRequire(new URL('../../../apps/web/package.json', import.meta.url));
const sharp = requireWeb('sharp') as (input: unknown) => any;
const fps = 30;
const cues: CueId[] = ['soft-transition', 'emphasis-tick', 'data-pop', 'flow-pulse', 'success-chime', 'paper-tap'];
const actions: Action[] = ['bar-grow', 'focus-dim', 'highlight', 'reveal', 'group-expand', 'number-count'];
const targetIdFor = (index: number) => index === 5 ? 'chart-value-6' : `chart-bar-${index + 1}`;
const results: Record<string, unknown>[] = [];
const failures: string[] = [];

function run(command: string, args: string[], encoding: BufferEncoding = 'utf8'): string {
  return execFileSync(command, args, { encoding, windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
}

function hash(file: string): string { return createHash('sha256').update(readFileSync(file)).digest('hex'); }

function audio(file: string): Buffer {
  return execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:a:0', '-f', 'f32le', '-acodec', 'pcm_f32le', '-ac', '1', '-ar', '22050', 'pipe:1'], { windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
}

function sample(data: Buffer, index: number): number {
  const offset = index * 4;
  return offset + 4 <= data.length ? data.readFloatLE(offset) : 0;
}

function rms(data: Buffer, start: number, duration: number): number {
  const first = Math.floor(start * 22050), end = Math.min(data.length / 4, Math.ceil((start + duration) * 22050));
  let sum = 0;
  for (let i = first; i < end; i += 1) sum += sample(data, i) ** 2;
  return end > first ? Math.sqrt(sum / (end - first)) : 0;
}

function maxPeak(data: Buffer): number {
  let peak = 0;
  for (let i = 0; i + 4 <= data.length; i += 4) peak = Math.max(peak, Math.abs(data.readFloatLE(i)));
  return peak;
}

function windowPeak(data: Buffer, start: number, duration: number): number {
  const first = Math.floor(start * 22050), end = Math.min(data.length / 4, Math.ceil((start + duration) * 22050));
  let peak = 0;
  for (let i = first; i < end; i += 1) peak = Math.max(peak, Math.abs(sample(data, i)));
  return peak;
}

function sceneFor(mode: 'sequential' | 'overlap'): Scene {
  const beats = cues.map((_, index) => ({
    id: `beat-${index + 1}`, narrationText: '', contentText: `动作 ${index + 1}`, targetIds: [targetIdFor(index)], label: `动作 ${index + 1}`,
  }));
  const motionPresets = actions.map((action, index) => ({
    targetId: targetIdFor(index), beatRef: `beat-${index + 1}`, action,
    durationPolicy: 'beat' as const, easingPreset: 'ease-out' as const, reducedMotionFallback: 'fade' as const,
    parameters: action === 'bar-grow' ? { startPercent: 0 }
      : action === 'focus-dim' ? { dimOpacity: .35 }
      : action === 'highlight' ? { strength: .7 }
      : action === 'reveal' ? { direction: 'up' as const, staggerFrames: 0 }
      : action === 'group-expand' ? { startScale: .6 }
      : action === 'number-count' ? { decimals: 0 }
      : { startPercent: 0 },
  }));
  const sfxCues = cues.map((cueId, index) => ({
    id: `cue-${cueId}`, cueId, targetId: targetIdFor(index),
    beatRef: mode === 'overlap' ? 'beat-1' : `beat-${index + 1}`,
    offsetSeconds: .22, durationSeconds: sfxCueRegistry[cueId].durationSeconds, gain: .8,
  }));
  return SceneSchema.parse({
    id: `six-cue-${mode}`, type: 'chart', title: '六类动作与本地音效', narration: '六段图表动作由本地音效逐段提示。', duration: 18,
    visual: { data: cues.map((cueId, index) => ({ label: cueId, value: 180 - index * 20 })) },
    visualPlan: { templateId: 'chart', narrativeIntent: 'data-story', keyFocus: '每段动作由beat及本地音效cue同步触发', beats, motionPresets },
    sfxCues,
  });
}

function boardFor(aspectRatio: Storyboard['aspectRatio'], scene: Scene, enabled: boolean): Storyboard {
  return StoryboardSchema.parse({
    title: `六cue动作同步 / ${aspectRatio}`, aspectRatio, styleId: 'minimal-tech', transition: 'none',
    bgmEnabled: false,
    subtitles: { enabled: false },
    soundEffects: { enabled, volume: .2, voiceDuck: .15, bgmDuck: .9, fadeIn: .03, fadeOut: .18 },
    scenes: [scene],
  });
}

async function finalEncode(raw: string, output: string): Promise<void> {
  const probe = JSON.parse(run('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'json', raw]));
  if (!probe.streams.some((item: any) => item.codec_type === 'audio')) {
    await copyFile(raw, output);
    return;
  }
  run('ffmpeg', ['-v', 'error', '-y', '-i', raw, '-map', '0:v:0', '-map', '0:a:0', '-c:v', 'copy', '-af', FINAL_AUDIO_LIMITER_FILTER, '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart', output]);
}

async function render(input: { serveUrl: string; board: Storyboard; temp: string; name: string; scale: number }): Promise<{ path: string; audio: Buffer; peak: number; dimensions: { width: number; height: number } }> {
  const props = { storyboard: input.board };
  const composition = await selectComposition({ serveUrl: input.serveUrl, id: 'ExplainerVideo', inputProps: props });
  const raw = join(input.temp, `${input.name}-raw.mp4`);
  const output = join(root, `${input.name}.mp4`);
  await renderMedia({ composition, serveUrl: input.serveUrl, inputProps: props, codec: 'h264', outputLocation: raw, scale: input.scale, concurrency: 2, logLevel: 'error' });
  await finalEncode(raw, output);
  const probe = JSON.parse(run('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,width,height:format=duration', '-of', 'json', output]));
  const video = probe.streams.find((item: any) => item.codec_type === 'video');
  const track = probe.streams.some((item: any) => item.codec_type === 'audio') ? audio(output) : Buffer.alloc(0);
  return { path: output, audio: track, peak: maxPeak(track), dimensions: { width: video.width, height: video.height } };
}

async function actionFrameEvidence(input: { serveUrl: string; aspect: Storyboard['aspectRatio']; scene: Scene; rateLabel: string }): Promise<{ records: Record<string, unknown>[]; failures: string[] }> {
  const board = boardFor(input.aspect, input.scene, true);
  const props = { storyboard: board };
  const composition = await selectComposition({ serveUrl: input.serveUrl, id: 'ExplainerVideo', inputProps: props });
  const beats = resolveVisualBeatTimeline(input.scene, fps);
  const width = Math.round(composition.width * .5), height = Math.round(composition.height * .5);
  const records: Record<string, unknown>[] = [];
  const failures: string[] = [];
  for (let i = 0; i < cues.length; i += 1) {
    const beat = beats[i]!;
    const targetId = targetIdFor(i);
    const before = join(shots, `${input.aspect.replace(':', '-')}_${input.rateLabel}_beat-${i + 1}-start.png`);
    const active = join(shots, `${input.aspect.replace(':', '-')}_${input.rateLabel}_beat-${i + 1}-active.png`);
    const activeFrame = Math.min(beat.endFrame - 2, beat.startFrame + 15);
    await renderStill({ composition, serveUrl: input.serveUrl, inputProps: props, output: before, frame: beat.startFrame, scale: .5, imageFormat: 'png', logLevel: 'error' });
    await renderStill({ composition, serveUrl: input.serveUrl, inputProps: props, output: active, frame: activeFrame, scale: .5, imageFormat: 'png', logLevel: 'error' });
    const xCenter = (input.aspect === '16:9' ? .188 + i * .125 : .137 + i * .145) * width;
    const crop = input.aspect === '16:9'
      ? { left: Math.max(0, Math.round(xCenter - width * .045),), top: Math.round(height * .34), width: Math.round(width * .09), height: Math.round(height * .34) }
      : { left: Math.max(0, Math.round(xCenter - width * .045),), top: Math.round(height * .39), width: Math.round(width * .09), height: Math.round(height * .19) };
    const a = await sharp(before).extract(crop).removeAlpha().raw().toBuffer();
    const b = await sharp(active).extract(crop).removeAlpha().raw().toBuffer();
    let sum = 0;
    for (let j = 0; j < a.length; j += 1) sum += Math.abs(a[j]! - b[j]!);
    const mae = sum / a.length;
    if (mae <= .15) failures.push(`${input.aspect} ${targetId}/${actions[i]} target crop RGB MAE ${mae.toFixed(3)} <= 0.15`);
    const cue = input.scene.sfxCues![i]!;
    records.push({ cueId: cue.cueId, targetId: cue.targetId, beatRef: cue.beatRef, action: actions[i], beatStartFrame: beat.startFrame, cueFrame: resolveSfxCueStartFrame(input.scene, cue, fps), actionEvidenceFrame: activeFrame, targetCropRgbMae: mae, beforeStill: before, activeStill: active });
  }
  return { records, failures };
}

async function main() {
  await mkdir(root, { recursive: true });
  await mkdir(shots, { recursive: true });
  const temp = await mkdtemp(join(resolve(repo, 'data'), 'test-render-v19-sfx-six-actions-'));
  try {
    const publicDir = join(temp, 'public');
    const sfxDir = join(publicDir, 'audio', 'sfx');
    await mkdir(sfxDir, { recursive: true });
    for (const cue of cues) await copyFile(resolve(repo, 'apps', 'web', 'public', 'audio', 'sfx', `${cue}.wav`), join(sfxDir, `${cue}.wav`));
    const serveUrl = await bundle({ entryPoint: resolve(repo, 'apps', 'worker', 'src', 'entry.tsx'), publicDir, outDir: join(temp, 'bundle') });
    for (const aspect of ['16:9', '9:16'] as const) {
      const sequential = sceneFor('sequential');
      const offScene = SceneSchema.parse({ ...sequential, sfxCues: [] });
      const on = await render({ serveUrl, board: boardFor(aspect, sequential, true), temp, name: `${aspect.replace(':', '-')}-six-cues-sequential`, scale: .5 });
      const off = await render({ serveUrl, board: boardFor(aspect, offScene, false), temp, name: `${aspect.replace(':', '-')}-six-cues-off`, scale: .5 });
      const beats = resolveVisualBeatTimeline(sequential, fps);
      const cueMetrics = cues.map((cueId, index) => {
        const cue = sequential.sfxCues![index]!;
        const startFrame = resolveSfxCueStartFrame(sequential, cue, fps);
        const start = startFrame / fps;
        const duration = sfxCueRegistry[cueId].durationSeconds;
        const activeWindow = Math.min(.12, duration / 2);
        const onRms = rms(on.audio, start + Math.min(.08, duration / 3), activeWindow);
        const offRms = rms(off.audio, start + Math.min(.08, duration / 3), activeWindow);
        const delta = Math.sqrt((onRms - offRms) ** 2);
        assert.ok(onRms > .001, `${cueId} is present at its cue window`);
        assert.ok(delta > .0001, `${cueId} changes the local SFX-off comparison (${delta.toFixed(5)})`);
        return { cueId, targetId: cue.targetId, beatRef: cue.beatRef, action: actions[index], beatStartFrame: beats[index]!.startFrame, cueFrame: startFrame, cueSeconds: start, onWindowRms: onRms, offWindowRms: offRms, mixVsSfxOffRmsDelta: delta };
      });
      assert.ok(on.peak < .96, `${aspect} six distinct cues stay below the shared limiter ceiling (peak=${on.peak.toFixed(4)})`);
      const frameEvidence = await actionFrameEvidence({ serveUrl, aspect, scene: sequential, rateLabel: 'six-actions' });
      failures.push(...frameEvidence.failures);

      const overlap = sceneFor('overlap');
      const overlapOutput = await render({ serveUrl, board: boardFor(aspect, overlap, true), temp, name: `${aspect.replace(':', '-')}-six-cues-overlap-stress`, scale: .5 });
      assert.ok(overlapOutput.peak < .96, `${aspect} six-way overlap stays below the limiter ceiling (peak=${overlapOutput.peak.toFixed(4)})`);
      const overlapMetrics = cueMetrics.map((item, index) => {
        const cue = overlap.sfxCues![index]!;
        const start = resolveSfxCueStartFrame(overlap, cue, fps) / fps;
        const duration = sfxCueRegistry[cue.cueId].durationSeconds;
        const window = Math.min(.12, duration / 2);
        const activeStart = start + Math.min(.08, duration / 3);
        const overlapRms = rms(overlapOutput.audio, activeStart, window);
        const overlapPeak = windowPeak(overlapOutput.audio, activeStart, window);
        const ratio = overlapRms / Math.max(1e-6, Number(item.onWindowRms));
        assert.ok(overlapRms > .001, `${cue.cueId} stays audible in six-way overlap`);
        if (ratio >= 3) failures.push(`${aspect} ${cue.cueId} six-way overlap RMS ${ratio.toFixed(2)}x exceeds 3x the sequential cue window`);
        return { cueId: cue.cueId, beatRef: cue.beatRef, sharedCueFrame: resolveSfxCueStartFrame(overlap, cue, fps), overlapWindowRms: overlapRms, overlapPeak, sequentialSingleCueWindowRms: item.onWindowRms, rmsRatioToSequential: ratio };
      });
      results.push({ aspect, resolution: on.dimensions, durationSeconds: 18, scale: .5, profile: { bgmVolume: 0, sfxVolume: .2, bgmDuck: .9, voiceDuck: .15 }, sequential: { path: on.path, sha256: hash(on.path), peak: on.peak }, sfxOff: { path: off.path, sha256: hash(off.path) }, overlapStress: { path: overlapOutput.path, sha256: hash(overlapOutput.path), peak: overlapOutput.peak, cueWindowMetrics: overlapMetrics }, cues: cueMetrics, actionFrames: frameEvidence.records });
    }
    const report = { limiter: FINAL_AUDIO_LIMITER_FILTER, actionMap: cues.map((cueId, i) => ({ cueId, targetId: targetIdFor(i), beatRef: `beat-${i + 1}`, action: actions[i] })), failures, results };
    await writeFile(join(shots, 'sfx-six-actions-summary.json'), JSON.stringify(report, null, 2), 'utf8');
    if (failures.length) throw new Error(`Action evidence failures (partial summary written): ${failures.join('; ')}`);
    console.log(JSON.stringify(report));
  } finally {
    await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

void main().catch(error => { console.error(error); process.exitCode = 1; });
