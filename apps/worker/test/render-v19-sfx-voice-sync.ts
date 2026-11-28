import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { bundle } from '@remotion/bundler';
import { renderMedia, renderStill, selectComposition } from '@remotion/renderer';
import { SceneSchema, StoryboardSchema, resolveVisualBeatTimeline, type Scene, type Storyboard } from '@m2v/schema';
import { resolveAudioDuckGain, resolveAudioMixHeadroomScale, resolveBgmFrameGain, resolveSfxCueFadeEnvelope, resolveSfxCueInstances, resolveSfxCueStartFrame } from '../../../packages/video/src/sfx';
import { visualQaChromiumOptions } from '../src/visual-qa';
import { FINAL_AUDIO_LIMITER_FILTER } from '../src/render-ffmpeg';

type SapiFile = {
  voice: string;
  engine: string;
  rate: number;
  timingKind: string;
  narration: string;
  events: { characterPosition: number; characterCount: number; startSeconds: number }[];
};
type Mode = 'mix' | 'sfx-off' | 'bgm-off' | 'voice-only' | 'strong-duck' | 'strong-duck-control' | 'bgm-duck-control';
type VariantResult = { mode: Mode; path: string; sha256: string; duration: number; rawPeak: number; peak: number; audio: Buffer };

const repo = process.cwd();
const outputRoot = resolve(repo, 'docs', 'outputs', 'V1.9.0', 'sfx-voice-sync');
const screenshotRoot = resolve(repo, 'docs', 'screenshots', 'v1.9.0', 'sfx-voice-sync');
const psScript = resolve(repo, 'apps', 'worker', 'test', 'fixtures', 'synthesize-sapi-timings.ps1');
const edgePath = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const browserExecutable = process.env.REMOTION_BROWSER_EXECUTABLE === 'bundled'
  ? undefined
  : process.env.REMOTION_BROWSER_EXECUTABLE?.trim() || (process.platform === 'win32' && existsSync(edgePath) ? edgePath : undefined);
const webRequire = createRequire(new URL('../../../apps/web/package.json', import.meta.url));
const sharp = webRequire('sharp') as (input: unknown) => any;
const fps = 30;
const sampleRate = 22050;
const spokenLines = ['第一阶段，校验请求并记录追踪编号。', '第二阶段，更新服务状态并返回结果。'];
const narration = spokenLines.join('');
const results: Record<string, unknown>[] = [];
const validationFailures: string[] = [];

function normalizedSpeech(text: string): string {
  return text.normalize('NFKC').replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase();
}

function speechCharacterCoverage(expected: string, actual: string): number {
  const left = [...normalizedSpeech(expected)], right = [...normalizedSpeech(actual)];
  const row = Array(right.length + 1).fill(0) as number[];
  for (const char of left) {
    let diagonal = 0;
    for (let j = 1; j <= right.length; j += 1) {
      const previous = row[j]!;
      row[j] = char === right[j - 1] ? diagonal + 1 : Math.max(row[j]!, row[j - 1]!);
      diagonal = previous;
    }
  }
  return left.length ? row[right.length]! / left.length : 0;
}

function run(command: string, args: string[], encoding: BufferEncoding = 'utf8'): string {
  return execFileSync(command, args, { encoding, windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
}

function ffprobe(file: string): { duration: number; width: number; height: number; audioCodec?: string } {
  const value = JSON.parse(run('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name,width,height:format=duration', '-of', 'json', file]));
  const video = value.streams.find((stream: any) => stream.codec_type === 'video');
  const audio = value.streams.find((stream: any) => stream.codec_type === 'audio');
  assert.ok(video, `${file} contains a video stream`);
  assert.ok(audio, `${file} contains an audio stream`);
  return { duration: Number(value.format.duration), width: video.width, height: video.height, audioCodec: audio.codec_name };
}

function sha256(file: string): string {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function decodeAudio(file: string): Buffer {
  return execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:a:0', '-f', 'f32le', '-acodec', 'pcm_f32le', '-ac', '1', '-ar', String(sampleRate), 'pipe:1'], { windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
}

function sample(audio: Buffer, index: number): number {
  const byte = index * 4;
  return byte >= 0 && byte + 4 <= audio.length ? audio.readFloatLE(byte) : 0;
}

function windowRms(audio: Buffer, startSeconds: number, durationSeconds: number): number {
  const first = Math.max(0, Math.floor(startSeconds * sampleRate));
  const end = Math.min(audio.length / 4, Math.floor((startSeconds + durationSeconds) * sampleRate));
  if (end <= first) return 0;
  let sum = 0;
  for (let index = first; index < end; index += 1) sum += sample(audio, index) ** 2;
  return Math.sqrt(sum / (end - first));
}

function windowDiffRms(left: Buffer, right: Buffer, startSeconds: number, durationSeconds: number): number {
  const first = Math.max(0, Math.floor(startSeconds * sampleRate));
  const end = Math.min(left.length / 4, right.length / 4, Math.floor((startSeconds + durationSeconds) * sampleRate));
  if (end <= first) return 0;
  let sum = 0;
  for (let index = first; index < end; index += 1) sum += (sample(left, index) - sample(right, index)) ** 2;
  return Math.sqrt(sum / (end - first));
}

function peak(audio: Buffer): number {
  let result = 0;
  for (let offset = 0; offset + 4 <= audio.length; offset += 4) result = Math.max(result, Math.abs(audio.readFloatLE(offset)));
  return result;
}

function peakWindow(audio: Buffer, startSeconds: number, durationSeconds: number): number {
  const start = Math.max(0, Math.floor(startSeconds * sampleRate));
  const end = Math.min(audio.length / 4, Math.ceil((startSeconds + durationSeconds) * sampleRate));
  let result = 0;
  for (let index = start; index < end; index += 1) result = Math.max(result, Math.abs(sample(audio, index)));
  return result;
}

function edgeJump(audio: Buffer, fromStart: boolean): number {
  const samples = audio.length / 4;
  if (samples < 2) return 0;
  const left = fromStart ? 0 : samples - 2;
  return Math.abs(sample(audio, left + 1) - sample(audio, left));
}

function scaledReference(audio: Buffer, scene: Scene, voice: { duration: number }, cues: NonNullable<Scene['sfxCues']>, fpsValue: number): Buffer {
  const out = Buffer.allocUnsafe(audio.length);
  const totalFrames = Math.round(voice.duration * fpsValue);
  const voiceFrames = Math.round((scene.audioDuration ?? scene.duration ?? voice.duration) * fpsValue);
  const cueInstances = resolveSfxCueInstances(scene, cues, fpsValue);
  const activityWindows = [
    { startFrame: 0, endFrame: voiceFrames },
    ...cueInstances.map(cue => ({ startFrame: cue.startFrame, endFrame: cue.startFrame + cue.durationFrames })),
  ];
  const frameScales = Array.from({ length: totalFrames }, (_, frame) => {
    const bgmDuck = resolveAudioDuckGain(frame, activityWindows, .1);
    const bgmGain = resolveBgmFrameGain({ frame, totalFrames, baseVolume: .12, fadeInFrames: Math.round(.08 * fpsValue), fadeOutFrames: Math.round(.22 * fpsValue), duckGain: bgmDuck });
    const sfxGains = cueInstances.flatMap(cue => {
      const activeCues = cueInstances.filter(item => frame >= item.startFrame && frame < item.startFrame + item.durationFrames);
      if (frame < cue.startFrame || frame >= cue.startFrame + cue.durationFrames || !activeCues.length) return [];
      const voiceDuck = resolveAudioDuckGain(frame, [{ startFrame: 0, endFrame: voiceFrames }], .85);
      const envelope = resolveSfxCueFadeEnvelope({ frame: frame - cue.startFrame, durationFrames: cue.durationFrames, fadeInFrames: Math.round(.03 * fpsValue), fadeOutFrames: Math.round(.18 * fpsValue) });
      return [Math.max(0, Math.min(.8, .2 * cue.cue.gain / activeCues.length * envelope * voiceDuck))];
    });
    return resolveAudioMixHeadroomScale({ voiceGains: frame < voiceFrames ? [1] : [], bgmGain, sfxGains });
  });
  for (let offset = 0; offset + 4 <= audio.length; offset += 4) {
    const sampleIndex = offset / 4;
    const frame = Math.min(totalFrames - 1, Math.floor(sampleIndex / sampleRate * fpsValue));
    out.writeFloatLE(audio.readFloatLE(offset) * (frameScales[frame] ?? 1), offset);
  }
  return out;
}

function writeToneWav(file: string, durationSeconds: number): void {
  const frames = Math.floor(sampleRate * durationSeconds);
  const dataSize = frames * 2;
  const wav = Buffer.alloc(44 + dataSize);
  wav.write('RIFF', 0); wav.writeUInt32LE(36 + dataSize, 4); wav.write('WAVE', 8);
  wav.write('fmt ', 12); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRate, 24); wav.writeUInt32LE(sampleRate * 2, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
  wav.write('data', 36); wav.writeUInt32LE(dataSize, 40);
  const chords = [[220, 330, 440, 554], [196, 294, 392, 494], [247, 370, 440, 587], [220, 330, 415, 523]];
  const chordFrames = Math.round(3 * sampleRate);
  for (let index = 0; index < frames; index += 1) {
    const fade = Math.min(1, index / 300, (frames - 1 - index) / 300);
    const chord = chords[Math.floor(index / chordFrames) % chords.length]!;
    const phase = (index % chordFrames) / chordFrames;
    const pulse = .72 + .28 * Math.sin(Math.PI * 2 * phase);
    const value = chord.reduce((sum, frequency, toneIndex) => sum + Math.sin(2 * Math.PI * frequency * index / sampleRate) / (toneIndex + 1), 0) * 4300 * fade * pulse;
    wav.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(value))), 44 + index * 2);
  }
  writeFileSync(file, wav);
}

async function makeVoice(temp: string, rate: number): Promise<{ wav: string; info: SapiFile; duration: number }> {
  const request = join(temp, `sapi-${rate}.json`);
  const wav = join(temp, `speech-rate-${rate}.wav`);
  const json = join(temp, `speech-rate-${rate}.timings.json`);
  await writeFile(request, JSON.stringify({ narration, rate }), 'utf8');
  run('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', psScript, '-InputJson', request, '-OutputWav', wav, '-OutputJson', json]);
  const info = JSON.parse((await readFile(json, 'utf8')).replace(/^\uFEFF/u, '')) as SapiFile;
  assert.equal(info.voice, 'Microsoft Huihui Desktop');
  assert.equal(info.engine, 'Windows System.Speech / SAPI');
  assert.equal(info.rate, rate);
  assert.equal(info.narration, narration);
  const duration = Number(run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', wav]).trim());
  assert.ok(duration > 0 && info.events.length > 0);
  return { wav, info, duration };
}

function timingsFromSapi(info: SapiFile, duration: number): NonNullable<Scene['wordTimings']> {
  const events = [...info.events].sort((a, b) => a.startSeconds - b.startSeconds || a.characterPosition - b.characterPosition);
  const last = events.at(-1)!.startSeconds;
  assert.ok(last > 0);
  const scale = duration / last;
  const spans = events.map((event, index) => {
    assert.ok(event.characterPosition >= 0 && event.characterCount > 0 && event.characterPosition + event.characterCount <= narration.length);
    const next = events[index + 1]?.startSeconds;
    const start = event.startSeconds * scale;
    const end = next === undefined ? duration : next * scale;
    return { text: narration.slice(event.characterPosition, event.characterPosition + event.characterCount), start: Math.min(start, duration - .02), end: Math.min(duration, Math.max(start + .02, end)) };
  }).filter(item => item.text.trim());
  assert.equal(normalizedSpeech(spans.map(span => span.text).join('')), normalizedSpeech(narration), `rate ${info.rate}: SAPI spans cover all spoken text in order`);
  return spans;
}

function sceneFor(input: { rate: number; voiceSrc: string; voice: { info: SapiFile; duration: number }; mode: Mode }): Scene {
  const beatPlan = [
    { id: 'beat-a', narrationText: spokenLines[0]!, contentText: '校验请求并记录追踪编号', targetIds: ['chart-bar-1'], label: '校验请求' },
    { id: 'beat-b', narrationText: spokenLines[1]!, contentText: '更新服务状态并返回结果', targetIds: ['chart-bar-2'], label: '更新服务' },
  ];
  const cues = [
    { id: 'cue-a', cueId: 'data-pop' as const, targetId: 'chart-bar-1', beatRef: 'beat-a', offsetSeconds: .10, durationSeconds: .42, gain: .85 },
    { id: 'cue-b', cueId: 'success-chime' as const, targetId: 'chart-bar-2', beatRef: 'beat-b', offsetSeconds: .10, durationSeconds: .7, gain: .7 },
  ];
  return SceneSchema.parse({
      id: `sfx-voice-rate-${input.rate}`, type: 'chart', title: '请求处理阶段', narration,
      duration: input.voice.duration, audioSrc: input.voiceSrc, audioDuration: input.voice.duration,
      wordTimings: timingsFromSapi(input.voice.info, input.voice.duration),
      visual: { data: [{ label: '阶段一', value: 180 }, { label: '阶段二', value: 125 }] },
      visualPlan: {
        templateId: 'chart', narrativeIntent: 'data-story', keyFocus: '按旁白阶段展示服务处理状态',
        beats: beatPlan,
        motionPresets: [
          { targetId: 'chart-bar-1', beatRef: 'beat-a', action: 'bar-grow', durationPolicy: 'beat', easingPreset: 'ease-out', reducedMotionFallback: 'fade', parameters: { startPercent: 0 } },
          { targetId: 'chart-bar-2', beatRef: 'beat-b', action: 'bar-grow', durationPolicy: 'beat', easingPreset: 'ease-out', reducedMotionFallback: 'fade', parameters: { startPercent: 0 } },
        ],
      },
      sfxCues: input.mode === 'sfx-off' || input.mode === 'voice-only' ? [] : cues,
  });
}

function boardFor(scene: Scene, aspect: Storyboard['aspectRatio'], mode: Mode): Storyboard {
  const includeBgm = mode !== 'bgm-off' && mode !== 'voice-only';
  return StoryboardSchema.parse({
    title: 'SFX real speech sync validation', aspectRatio: aspect, styleId: 'minimal-tech', transition: 'none',
    ...(includeBgm ? { bgmSrc: 'projects/v19-sfx-voice/assets/music-bed.wav', bgmVolume: .12, bgmFadeIn: .08, bgmFadeOut: .22 } : { bgmEnabled: false }),
    scenes: [scene],
    soundEffects: {
      enabled: mode !== 'sfx-off' && mode !== 'voice-only',
      volume: mode === 'strong-duck-control' ? 0 : .2,
      voiceDuck: mode === 'strong-duck' || mode === 'strong-duck-control' ? .8 : .15,
      bgmDuck: mode === 'bgm-duck-control' ? .35 : .9, fadeIn: .03, fadeOut: .18,
    },
  });
}

function encodeFinalMix(raw: string, output: string): void {
  run('ffmpeg', ['-v', 'error', '-y', '-i', raw, '-map', '0:v:0', '-map', '0:a:0', '-c:v', 'copy', '-af', FINAL_AUDIO_LIMITER_FILTER, '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', output]);
}

async function renderVariant(input: { serveUrl: string; voice: Awaited<ReturnType<typeof makeVoice>>; temp: string; rate: number; aspect: Storyboard['aspectRatio']; mode: Mode }): Promise<VariantResult> {
  const voiceName = `speech-rate-${input.rate}.wav`;
  const voiceSrc = `projects/v19-sfx-voice/assets/${voiceName}`;
  const scene = sceneFor({ rate: input.rate, voiceSrc, voice: input.voice, mode: input.mode });
  const board = boardFor(scene, input.aspect, input.mode);
  const beats = resolveVisualBeatTimeline(scene, fps);
  assert.deepEqual(beats.map(beat => beat.id), ['beat-a', 'beat-b']);
  const cueStarts = scene.sfxCues?.map(cue => resolveSfxCueStartFrame(scene, cue, fps)) ?? [];
  assert.equal(cueStarts.length, input.mode === 'sfx-off' || input.mode === 'voice-only' ? 0 : 2);
  if (cueStarts.length) {
    assert.equal(cueStarts[0], beats[0]!.startFrame + 3, 'cue A is anchored to visual action beat A with a 100ms offset');
    assert.equal(cueStarts[1], beats[1]!.startFrame + 3, 'cue B is anchored to visual action beat B with a 100ms offset');
  }
  const props = { storyboard: board };
  const composition = await selectComposition({ serveUrl: input.serveUrl, id: 'ExplainerVideo', inputProps: props, browserExecutable });
  const raw = join(input.temp, `${input.aspect.replace(':', '-')}-${input.rate}-${input.mode}-raw.mp4`);
  const output = join(outputRoot, `V1.9.0_${input.aspect.replace(':', '-')}_rate-${input.rate}_${input.mode}.mp4`);
  await renderMedia({ composition, serveUrl: input.serveUrl, inputProps: props, browserExecutable, codec: 'h264', outputLocation: raw, concurrency: 2, logLevel: 'error' });
  const rawPeak = peak(decodeAudio(raw));
  assert.ok(rawPeak < .96, `${input.mode} raw Remotion AAC mix stays under headroom ceiling before Worker re-encode (peak=${rawPeak.toFixed(4)})`);
  encodeFinalMix(raw, output);
  const probe = ffprobe(output);
  assert.equal(probe.audioCodec, 'aac');
  assert.deepEqual({ width: probe.width, height: probe.height }, input.aspect === '16:9' ? { width: 1920, height: 1080 } : { width: 1080, height: 1920 });
  assert.ok(Math.abs(probe.duration - input.voice.duration) < .25, `${input.mode} duration matches the spoken WAV (${probe.duration.toFixed(3)}s / ${input.voice.duration.toFixed(3)}s)`);
  const audio = decodeAudio(output);
  const measuredPeak = peak(audio);
  assert.ok(measuredPeak < .96, `${input.mode} final mix stays under the shared 0.95 limiter ceiling (peak=${measuredPeak.toFixed(4)})`);
  assert.ok(measuredPeak > .08, `${input.mode} remains audible after final encoding`);
  return { mode: input.mode, path: output, sha256: sha256(output), duration: probe.duration, rawPeak, peak: measuredPeak, audio };
}

function diffWindow(left: Buffer, right: Buffer, start: number, duration: number): number {
  return windowDiffRms(left, right, start, duration);
}

async function compareVisualAndExport(input: { serveUrl: string; scene: Scene; aspect: Storyboard['aspectRatio']; frame: number; output: string; temp: string }): Promise<number> {
  const board = boardFor(input.scene, input.aspect, 'mix');
  const props = { storyboard: board };
  const composition = await selectComposition({ serveUrl: input.serveUrl, id: 'ExplainerVideo', inputProps: props, browserExecutable });
  const still = join(screenshotRoot, `${input.aspect.replace(':', '-')}_rate-${input.scene.id.match(/-(-?\d+)$/)?.[1]}_cue-frame-${input.frame}.png`);
  const decoded = join(input.temp, `decode-${input.frame}.png`);
  await renderStill({ composition, serveUrl: input.serveUrl, inputProps: props, browserExecutable, output: still, frame: input.frame, scale: 1, imageFormat: 'png', logLevel: 'error' });
  run('ffmpeg', ['-v', 'error', '-y', '-i', input.output, '-ss', (input.frame / fps).toFixed(6), '-frames:v', '1', decoded]);
  const left = await sharp(still).removeAlpha().raw().toBuffer();
  const right = await sharp(decoded).removeAlpha().raw().toBuffer();
  assert.equal(left.length, right.length);
  let total = 0;
  for (let offset = 0; offset < left.length; offset += 1) total += Math.abs(left[offset]! - right[offset]!);
  return total / left.length;
}

async function compareActionBeatFrames(input: { serveUrl: string; scene: Scene; aspect: Storyboard['aspectRatio']; beatStart: number; activeFrame: number; rate: number }): Promise<number> {
  const board = boardFor(input.scene, input.aspect, 'mix');
  const props = { storyboard: board };
  const composition = await selectComposition({ serveUrl: input.serveUrl, id: 'ExplainerVideo', inputProps: props, browserExecutable });
  const prefix = `${input.aspect.replace(':', '-')}_rate-${input.rate}_beat-b`;
  const before = join(screenshotRoot, `${prefix}-start-${input.beatStart}.png`);
  const active = join(screenshotRoot, `${prefix}-active-${input.activeFrame}.png`);
  await renderStill({ composition, serveUrl: input.serveUrl, inputProps: props, browserExecutable, output: before, frame: input.beatStart, scale: 1, imageFormat: 'png', logLevel: 'error' });
  await renderStill({ composition, serveUrl: input.serveUrl, inputProps: props, browserExecutable, output: active, frame: input.activeFrame, scale: 1, imageFormat: 'png', logLevel: 'error' });
  const width = input.aspect === '16:9' ? 1920 : 1080;
  const crop = input.aspect === '16:9'
    ? { left: Math.round(width * .54), top: 360, width: Math.round(width * .36), height: 410 }
    : { left: Math.round(width * .54), top: 760, width: Math.round(width * .36), height: 330 };
  const a = await sharp(before).extract(crop).removeAlpha().raw().toBuffer();
  const b = await sharp(active).extract(crop).removeAlpha().raw().toBuffer();
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) sum += Math.abs(a[i]! - b[i]!);
  return sum / a.length;
}

async function main() {
  assert.equal(FINAL_AUDIO_LIMITER_FILTER, 'alimiter=limit=0.95:attack=5:release=60:level=false:latency=true', 'runner uses the exact Worker final audio filter');
  await mkdir(outputRoot, { recursive: true });
  await mkdir(screenshotRoot, { recursive: true });
  const temp = await mkdtemp(join(resolve(repo, 'data'), 'test-render-v19-sfx-voice-sync-'));
  try {
    const publicDir = join(temp, 'public');
    const projectAssets = join(publicDir, 'projects', 'v19-sfx-voice', 'assets');
    const publicSfx = join(publicDir, 'audio', 'sfx');
    await mkdir(projectAssets, { recursive: true });
    await mkdir(publicSfx, { recursive: true });
    const sfxIds = ['data-pop', 'success-chime'] as const;
    for (const cue of sfxIds) await copyFile(resolve(repo, 'apps', 'web', 'public', 'audio', 'sfx', `${cue}.wav`), join(publicSfx, `${cue}.wav`));
    writeToneWav(join(projectAssets, 'music-bed.wav'), 12);

    const voiceByRate = new Map<number, Awaited<ReturnType<typeof makeVoice>>>();
    for (const rate of [-4, 4]) {
      const voice = await makeVoice(temp, rate);
      voiceByRate.set(rate, voice);
      await copyFile(voice.wav, join(projectAssets, `speech-rate-${rate}.wav`));
    }
    const serveUrl = await bundle({ entryPoint: resolve(repo, 'apps', 'worker', 'src', 'entry.tsx'), publicDir, outDir: join(temp, 'bundle') });
    const options = visualQaChromiumOptions();
    const browserName = options ? 'SwiftShader CPU-only Chromium' : 'default Chromium';
    console.log(`SFX/real-voice sync MP4 validation uses ${browserName}; Worker final audio filter: ${FINAL_AUDIO_LIMITER_FILTER}`);

    for (const aspect of ['16:9', '9:16'] as const) {
      for (const rate of [-4, 4] as const) {
        const voice = voiceByRate.get(rate)!;
        const representative = aspect === '16:9' && rate === -4;
        const modes: Mode[] = representative
          ? ['mix', 'sfx-off', 'bgm-off', 'voice-only', 'strong-duck', 'strong-duck-control', 'bgm-duck-control']
          : ['mix', 'sfx-off', 'voice-only'];
        const rendered = new Map<Mode, VariantResult>();
        for (const mode of modes) {
          const result = await renderVariant({ serveUrl, voice, temp, rate, aspect, mode });
          rendered.set(mode, result);
        }

        const mix = rendered.get('mix')!;
        const sfxOff = rendered.get('sfx-off')!;
        const bgmOff = rendered.get('bgm-off');
        const voiceOnly = rendered.get('voice-only')!;
        const highDuck = rendered.get('strong-duck');
        const highDuckControl = rendered.get('strong-duck-control');
        const bgmDuckControl = rendered.get('bgm-duck-control');
        const scene = sceneFor({ rate, voiceSrc: `projects/v19-sfx-voice/assets/speech-rate-${rate}.wav`, voice, mode: 'mix' });
        const beats = resolveVisualBeatTimeline(scene, fps);
        const cues = scene.sfxCues!;

        const cueMetrics = cues.map((cue, index) => {
          const expectedFrame = resolveSfxCueStartFrame(scene, cue, fps);
          const start = expectedFrame / fps;
          const duration = cue.durationSeconds ?? (index === 0 ? .42 : .7);
          const center = diffWindow(mix.audio, sfxOff.audio, start + Math.min(.12, duration / 3), Math.min(.16, duration / 2));
          const pre = diffWindow(mix.audio, sfxOff.audio, Math.max(0, start - .08), .06);
          const post = diffWindow(mix.audio, sfxOff.audio, start + duration + .05, .06);
          assert.ok(center > .0015, `${cue.id} produces measurable audible MP4 energy at its beat-relative window (${center.toFixed(5)})`);
          assert.ok(pre < center * .8, `${cue.id} fades in without an abrupt onset (pre=${pre.toFixed(5)}, active=${center.toFixed(5)})`);
          assert.ok(post < center * .8, `${cue.id} fades out without an abrupt tail (post=${post.toFixed(5)}, active=${center.toFixed(5)})`);

          const duckCenter = highDuck && highDuckControl
            ? diffWindow(highDuck.audio, highDuckControl.audio, start + Math.min(.12, duration / 3), Math.min(.16, duration / 2))
            : undefined;
          if (duckCenter !== undefined) assert.ok(duckCenter < center * .55, `${cue.id} respects stronger voice ducking in decoded AAC (${duckCenter.toFixed(5)} < ${center.toFixed(5)})`);
          return { cueId: cue.cueId, beatRef: cue.beatRef, targetId: cue.targetId, beatStartFrame: beats.find(beat => beat.id === cue.beatRef)!.startFrame, cueStartFrame: expectedFrame, cueStartSeconds: start, activeRms: center, preRms: pre, postRms: post, strongDuckRms: duckCenter ?? null };
        });

        const sfxDifference = windowDiffRms(mix.audio, sfxOff.audio, .25, Math.min(1, voice.duration - .5));
        assert.ok(sfxDifference > .0015, `SFX can be disabled independently while BGM and speech remain (${sfxDifference.toFixed(5)})`);
        assert.ok(windowRms(sfxOff.audio, .3, Math.min(.6, voice.duration - .4)) > .02, 'speech remains audible with SFX disabled');
        const bgmDifference = bgmOff ? windowDiffRms(mix.audio, bgmOff.audio, .25, Math.min(1, voice.duration - .5)) : undefined;
        if (bgmOff) {
          assert.ok(bgmDifference! > .0015, `BGM can be disabled independently while SFX and speech remain (${bgmDifference!.toFixed(5)})`);
          assert.ok(windowRms(bgmOff.audio, .3, Math.min(.6, voice.duration - .4)) > .02, 'speech remains audible with BGM disabled');
        }

        const speechMetrics = beats.map((beat, index) => {
          const start = beat.startFrame / fps;
          const next = beats[index + 1] ? beats[index + 1]!.startFrame / fps : voice.duration;
          const analysisStart = Math.min(next - .08, start + .32);
          const analysisDuration = Math.max(.25, Math.min(.8, next - analysisStart - .04));
          // Match the voice-only reference to the shared headroom applied in the mix.
          // This is a conservative local proxy; AAC and actual speech dynamics still limit interpretation.
          const scaledVoice = scaledReference(voiceOnly.audio, scene, voice, cues, fps);
          const speechRms = windowRms(scaledVoice, analysisStart, analysisDuration);
          const bedRms = windowDiffRms(mix.audio, scaledVoice, analysisStart, analysisDuration);
          const snrDb = 20 * Math.log10(speechRms / Math.max(1e-6, bedRms));
          assert.ok(speechRms > .02, `${beat.id} speech-only reference is audible`);
          if (snrDb < 6) validationFailures.push(`${aspect} rate ${rate} ${beat.id} scale-matched speech clarity proxy ${snrDb.toFixed(2)} dB < 6 dB`);
          return { beatId: beat.id, startSeconds: analysisStart, durationSeconds: analysisDuration, referenceScale: 'per-frame global audio headroom matching', speechOnlyRms: speechRms, residualMixRms: bedRms, speechOverResidualMixDbProxy: snrDb };
        });

        const voiceEdges = {
          first5msPeak: peakWindow(mix.audio, 0, .005),
          last5msPeak: peakWindow(mix.audio, Math.max(0, mix.duration - .005), .005),
          first20msRms: windowRms(mix.audio, 0, .02),
          last20msRms: windowRms(mix.audio, Math.max(0, mix.duration - .02), .02),
          firstAdjacentSampleJump: edgeJump(mix.audio, true),
          lastAdjacentSampleJump: edgeJump(mix.audio, false),
        };
        assert.ok(voiceEdges.first5msPeak < .05, `mixed MP4 begins without a sample discontinuity (peak=${voiceEdges.first5msPeak.toFixed(4)})`);
        assert.ok(voiceEdges.last5msPeak < .05, `mixed MP4 ends without a sample discontinuity (peak=${voiceEdges.last5msPeak.toFixed(4)})`);
        assert.ok(voiceEdges.firstAdjacentSampleJump < .05, `mixed MP4 start adjacent-sample jump is small (${voiceEdges.firstAdjacentSampleJump.toFixed(4)})`);
        assert.ok(voiceEdges.lastAdjacentSampleJump < .05, `mixed MP4 end adjacent-sample jump is small (${voiceEdges.lastAdjacentSampleJump.toFixed(4)})`);

        const stillDiffs: number[] = [];
        for (let index = 0; index < cues.length; index += 1) {
          const frame = Math.min(Math.round(voice.duration * fps) - 2, resolveSfxCueStartFrame(scene, cues[index]!, fps) + 15);
          const diff = await compareVisualAndExport({ serveUrl, scene, aspect, frame, output: mix.path, temp });
          assert.ok(diff < 3, `preview and final limited MP4 agree at SFX/action beat frame ${frame} (RGB MAE=${diff.toFixed(3)})`);
          stillDiffs.push(diff);
        }
        const beatB = beats[1]!;
        const actionActiveFrame = Math.min(beatB.endFrame - 2, beatB.startFrame + 15);
        const actionCropMae = await compareActionBeatFrames({ serveUrl, scene, aspect, beatStart: beatB.startFrame, activeFrame: actionActiveFrame, rate });
        assert.ok(actionCropMae > .5, `target chart-bar-2 changes visibly after beat B starts (${actionCropMae.toFixed(3)} cropped RGB MAE)`);

        let speechRecognition: Record<string, unknown> | undefined;
        if (representative && bgmDuckControl) {
          const recognizeWav = async (variant: VariantResult, label: string) => {
            const wav = join(temp, `asr-${label}.wav`);
            run('ffmpeg', ['-v', 'error', '-y', '-i', variant.path, '-ss', '0', '-t', '8.4', '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wav]);
            const recognize = async (mode: 'dictation' | 'forced' | 'choices') => {
              const json = join(temp, `asr-${label}-${mode}.json`);
              run('powershell.exe', [
                '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', resolve(repo, 'apps', 'worker', 'test', 'fixtures', 'recognize-sapi-chinese.ps1'),
                '-InputWav', wav, '-OutputJson', json,
                ...(mode === 'forced' || mode === 'choices' ? ['-ExpectedPhrase', '第一阶段校验请求并记录追踪编号'] : []),
                ...(mode === 'choices' ? ['-AlternativePhrase', '第二阶段更新服务状态并返回结果'] : []),
              ]);
              return JSON.parse((await readFile(json, 'utf8')).replace(/^\uFEFF/u, '')) as Record<string, unknown>;
            };
            return { dictation: await recognize('dictation'), forcedPhrase: await recognize('forced'), twoChoice: await recognize('choices') };
          };
          const asrResults = {
            expected: '第一阶段校验请求并记录追踪编号',
            segment: { startSeconds: 0, durationSeconds: 8.4 },
            defaultMix: await recognizeWav(mix, 'default-mix'),
            bgmDuck35Control: await recognizeWav(bgmDuckControl, 'bgm-duck-35-control'),
            voiceOnly: await recognizeWav(voiceOnly, 'voice-only'),
          };
          const defaultTwoChoice = (asrResults.defaultMix as any).twoChoice;
          const controlTwoChoice = (asrResults.bgmDuck35Control as any).twoChoice;
          const defaultText = normalizedSpeech(String(defaultTwoChoice.text ?? ''));
          const expectedText = normalizedSpeech('第一阶段校验请求并记录追踪编号');
          const defaultCoverage = speechCharacterCoverage('第一阶段校验请求并记录追踪编号', String(defaultTwoChoice.text ?? ''));
          if (defaultText !== expectedText || defaultCoverage < 1 || Number(defaultTwoChoice.confidence) < .5) {
            validationFailures.push(`offline zh-CN two-choice ASR for default bgmDuck=.90 failed exact phrase: text=${String(defaultTwoChoice.text ?? '')}, confidence=${Number(defaultTwoChoice.confidence ?? 0).toFixed(3)}, coverage=${defaultCoverage.toFixed(2)}`);
          }
          speechRecognition = asrResults;
          await writeFile(join(screenshotRoot, 'sfx-voice-sync-asr-slow-16-9.json'), JSON.stringify({
            expectedText: '第一阶段校验请求并记录追踪编号', defaultCoverage, defaultTwoChoiceConfidence: Number(defaultTwoChoice.confidence ?? 0),
            controlTwoChoiceConfidence: Number(controlTwoChoice.confidence ?? 0), dictationIsInformationalOnly: true, results: asrResults,
          }, null, 2), 'utf8');
        }

        const summary = {
          aspect, rate, voice: voice.info.voice, engine: voice.info.engine, timingKind: voice.info.timingKind,
          wavDurationSeconds: voice.duration, beatFrames: beats.map(beat => ({ id: beat.id, startFrame: beat.startFrame, endFrame: beat.endFrame })),
          cues: cueMetrics,
          // These are rendered mix/control deltas. Dynamic global headroom means they do not isolate a single track's acoustic contribution.
          matrix: { representativeControls: representative, defaultLevels: { bgmVolume: .12, sfxVolume: .2, voiceDuck: .15, bgmDuck: .9 }, comparisonLevels: representative ? { bgmDuckControl: .35, voiceDuck: .15, voiceDuckStress: .8 } : undefined, modes: [...rendered.keys()] },
          mixControlDeltaRms: { sfxToggle: sfxDifference, ...(bgmDifference !== undefined ? { bgmToggle: bgmDifference } : {}) },
          speechClarityProxy: speechMetrics,
          audioEdgeSamples: voiceEdges,
          limiterPeak: mix.peak,
          highDuckPeak: highDuck?.peak ?? null,
          ...(speechRecognition ? { speechRecognition } : {}),
          previewExportRgbMae: stillDiffs,
          actionTargetEvidence: { targetId: 'chart-bar-2', beatId: beatB.id, beatStartFrame: beatB.startFrame, activeFrame: actionActiveFrame, activeOffsetFrames: actionActiveFrame - beatB.startFrame, croppedTargetRegionRgbMae: actionCropMae },
          outputs: [...rendered.values()].map(({ mode, path, sha256: hash, duration, peak: peakValue }) => ({ mode, path, sha256: hash, duration, peak: peakValue })),
        };
        results.push(summary);
        console.log(JSON.stringify(summary));
      }
    }
    const slow = results.filter(result => result.rate === -4) as any[];
    const fast = results.filter(result => result.rate === 4) as any[];
    for (const aspect of ['16:9', '9:16']) {
      const slowBeat = slow.find(result => result.aspect === aspect).beatFrames[1].startFrame;
      const fastBeat = fast.find(result => result.aspect === aspect).beatFrames[1].startFrame;
      assert.notEqual(slowBeat, fastBeat, `${aspect} regenerated SAPI timing moves beat B when speech rate changes`);
      assert.ok(Math.abs(slowBeat - fastBeat) >= 6, `${aspect} speed change visibly recalculates beat and cue timing (${slowBeat} -> ${fastBeat})`);
    }
    await writeFile(join(screenshotRoot, 'sfx-voice-sync-summary.json'), JSON.stringify({
      limiter: FINAL_AUDIO_LIMITER_FILTER,
      runMode: 'full default mix matrix',
      musicFixture: 'local synthesized four-chord loop with 220–587 Hz harmonics and slow pulse; used at the product-default BGM level, not a licensed production music track',
      results,
    }, null, 2), 'utf8');
    if (validationFailures.length) throw new Error(`Validation failures (summary written): ${validationFailures.join('; ')}`);
    console.log('Real SAPI speech, beat-relative SFX, independent BGM/SFX toggles, AAC peak and cue fade checks passed.');
  } finally {
    await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

void main().catch(error => { console.error(error); process.exitCode = 1; });
