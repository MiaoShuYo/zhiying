import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { bundle } from '@remotion/bundler';
import { renderMedia, selectComposition } from '@remotion/renderer';
import { SceneSchema, StoryboardSchema, resolveVisualBeatTimeline, type Scene, type Storyboard } from '@m2v/schema';
import { FINAL_AUDIO_LIMITER_FILTER } from '../src/render-ffmpeg';

type SapiFile = { voice: string; engine: string; rate: number; timingKind: string; narration: string; events: { characterPosition: number; characterCount: number; startSeconds: number }[] };
const repo = process.cwd();
const outDir = resolve(repo, 'docs', 'outputs', 'V1.9.0', 'sfx-voice-sync');
const reportDir = resolve(repo, 'docs', 'screenshots', 'v1.9.0', 'sfx-voice-sync');
const psSpeak = resolve(repo, 'apps', 'worker', 'test', 'fixtures', 'synthesize-sapi-timings.ps1');
const psRecognize = resolve(repo, 'apps', 'worker', 'test', 'fixtures', 'recognize-sapi-chinese.ps1');
const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const browserExecutable = process.env.REMOTION_BROWSER_EXECUTABLE === 'bundled' ? undefined : process.env.REMOTION_BROWSER_EXECUTABLE?.trim() || (process.platform === 'win32' && existsSync(edge) ? edge : undefined);
const fps = 30;
const sampleRate = 22050;
const lines = ['第一阶段，校验请求并记录追踪编号。', '第二阶段，更新服务状态并返回结果。'];
const narration = lines.join('');
const expectedFirstLine = '第一阶段校验请求并记录追踪编号';
const alternativeLine = '第二阶段更新服务状态并返回结果';

function run(command: string, args: string[], encoding: BufferEncoding = 'utf8'): string {
  return execFileSync(command, args, { encoding, windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
}

function sha256(file: string): string { return createHash('sha256').update(readFileSync(file)).digest('hex'); }

function peak(audio: Buffer): number {
  let value = 0;
  for (let i = 0; i + 4 <= audio.length; i += 4) value = Math.max(value, Math.abs(audio.readFloatLE(i)));
  return value;
}

function normalize(text: string): string { return text.normalize('NFKC').replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase(); }

function coverage(expected: string, actual: string): number {
  const left = [...normalize(expected)], right = [...normalize(actual)];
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

function writeChordBed(file: string, durationSeconds: number): void {
  const count = Math.floor(sampleRate * durationSeconds), bytes = count * 2;
  const wav = Buffer.alloc(44 + bytes);
  wav.write('RIFF', 0); wav.writeUInt32LE(36 + bytes, 4); wav.write('WAVE', 8); wav.write('fmt ', 12);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 2, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(bytes, 40);
  const chords = [[220, 330, 440, 554], [196, 294, 392, 494], [247, 370, 440, 587], [220, 330, 415, 523]];
  const chordFrames = Math.round(3 * sampleRate);
  for (let i = 0; i < count; i += 1) {
    const edgeFade = Math.min(1, i / 300, (count - 1 - i) / 300);
    const chord = chords[Math.floor(i / chordFrames) % chords.length]!;
    const pulse = .72 + .28 * Math.sin(Math.PI * 2 * (i % chordFrames) / chordFrames);
    const signal = chord.reduce((sum, frequency, toneIndex) => sum + Math.sin(2 * Math.PI * frequency * i / sampleRate) / (toneIndex + 1), 0) * 4300 * edgeFade * pulse;
    wav.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(signal))), 44 + i * 2);
  }
  writeFileSync(file, wav);
}

function sceneFromSapi(input: { wav: string; timing: SapiFile; duration: number; voiceSrc: string }): Scene {
  const ordered = [...input.timing.events].sort((a, b) => a.startSeconds - b.startSeconds || a.characterPosition - b.characterPosition);
  const scale = input.duration / ordered.at(-1)!.startSeconds;
  const wordTimings = ordered.map((event, index) => {
    const start = event.startSeconds * scale;
    const next = ordered[index + 1]?.startSeconds;
    return { text: narration.slice(event.characterPosition, event.characterPosition + event.characterCount), start, end: next === undefined ? input.duration : next * scale };
  }).filter(item => item.text.trim());
  return SceneSchema.parse({
    id: 'sfx-bgmduck-asr', type: 'chart', title: '请求处理阶段', narration, duration: input.duration,
    audioSrc: input.voiceSrc, audioDuration: input.duration, wordTimings,
    visual: { data: [{ label: '阶段一', value: 180 }, { label: '阶段二', value: 125 }] },
    visualPlan: {
      templateId: 'chart', narrativeIntent: 'data-story', keyFocus: '按旁白阶段展示服务处理状态',
      beats: [
        { id: 'beat-a', narrationText: lines[0]!, contentText: '校验请求并记录追踪编号', targetIds: ['chart-bar-1'], label: '校验请求' },
        { id: 'beat-b', narrationText: lines[1]!, contentText: '更新服务状态并返回结果', targetIds: ['chart-bar-2'], label: '更新服务' },
      ],
      motionPresets: [
        { targetId: 'chart-bar-1', beatRef: 'beat-a', action: 'bar-grow', durationPolicy: 'beat', easingPreset: 'ease-out', reducedMotionFallback: 'fade', parameters: { startPercent: 0 } },
        { targetId: 'chart-bar-2', beatRef: 'beat-b', action: 'bar-grow', durationPolicy: 'beat', easingPreset: 'ease-out', reducedMotionFallback: 'fade', parameters: { startPercent: 0 } },
      ],
    },
    sfxCues: [
      { id: 'cue-a', cueId: 'data-pop', targetId: 'chart-bar-1', beatRef: 'beat-a', offsetSeconds: .1, durationSeconds: .42, gain: .85 },
      { id: 'cue-b', cueId: 'success-chime', targetId: 'chart-bar-2', beatRef: 'beat-b', offsetSeconds: .1, durationSeconds: .7, gain: .7 },
    ],
  });
}

function board(scene: Scene, bgmDuck: number, voiceDuck: number, bgmVolume: number, sfxEnabled = true): Storyboard {
  return StoryboardSchema.parse({
    title: 'SFX BGM duck ASR validation', aspectRatio: '16:9', styleId: 'minimal-tech', transition: 'none',
    bgmSrc: 'projects/v19-sfx-voice/assets/music-bed.wav', bgmVolume, bgmFadeIn: .08, bgmFadeOut: .22,
    soundEffects: { enabled: sfxEnabled, volume: .2, voiceDuck, bgmDuck, fadeIn: .03, fadeOut: .18 },
    scenes: [scene],
  });
}

async function main() {
  await mkdir(outDir, { recursive: true }); await mkdir(reportDir, { recursive: true });
  const temp = await mkdtemp(join(resolve(repo, 'data'), 'test-render-v19-sfx-bgmduck-asr-'));
  try {
    const publicDir = join(temp, 'public'), assets = join(publicDir, 'projects', 'v19-sfx-voice', 'assets'), sfxDir = join(publicDir, 'audio', 'sfx');
    await mkdir(assets, { recursive: true }); await mkdir(sfxDir, { recursive: true });
    for (const cue of ['data-pop', 'success-chime']) await copyFile(resolve(repo, 'apps', 'web', 'public', 'audio', 'sfx', `${cue}.wav`), join(sfxDir, `${cue}.wav`));
    const request = join(temp, 'sapi-request.json'), voiceWav = join(assets, 'speech-rate--4.wav'), timingJson = join(temp, 'sapi-timings.json');
    await writeFile(request, JSON.stringify({ narration, rate: -4 }), 'utf8');
    run('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', psSpeak, '-InputJson', request, '-OutputWav', voiceWav, '-OutputJson', timingJson]);
    const timing = JSON.parse((await readFile(timingJson, 'utf8')).replace(/^\uFEFF/u, '')) as SapiFile;
    assert.equal(timing.voice, 'Microsoft Huihui Desktop'); assert.equal(timing.rate, -4);
    const duration = Number(run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', voiceWav]).trim());
    writeChordBed(join(assets, 'music-bed.wav'), 12);
    const voiceSrc = 'projects/v19-sfx-voice/assets/speech-rate--4.wav';
    const scene = sceneFromSapi({ wav: voiceWav, timing, duration, voiceSrc });
    const configs = [
      { bgmVolume: .12, bgmDuck: .9, voiceDuck: .15 },
      { bgmVolume: .12, bgmDuck: .9, voiceDuck: .45 },
      { bgmVolume: .12, bgmDuck: .9, voiceDuck: .7 },
    ];
    const serveUrl = await bundle({ entryPoint: resolve(repo, 'apps', 'worker', 'src', 'entry.tsx'), publicDir, outDir: join(temp, 'bundle') });
    const variants: Record<string, string> = {};
    for (const config of configs) {
      const storyboard = board(scene, config.bgmDuck, config.voiceDuck, config.bgmVolume), inputProps = { storyboard };
      const composition = await selectComposition({ serveUrl, id: 'ExplainerVideo', inputProps, browserExecutable });
      const label = `bgmvol-${config.bgmVolume.toFixed(2)}-duck-${config.bgmDuck.toFixed(2)}-voice-${config.voiceDuck.toFixed(2)}`;
      const raw = join(temp, `${label}-raw.mp4`), output = join(outDir, `V1.9.0_16-9_rate--4_${label}.mp4`);
      await renderMedia({ composition, serveUrl, inputProps, browserExecutable, codec: 'h264', outputLocation: raw, concurrency: 2, logLevel: 'error' });
      run('ffmpeg', ['-v', 'error', '-y', '-i', raw, '-map', '0:v:0', '-map', '0:a:0', '-c:v', 'copy', '-af', FINAL_AUDIO_LIMITER_FILTER, '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', output]);
      variants[label] = output;
    }
    const sfxControlPaths: Record<string, string> = {};
    for (const config of configs) {
      const label = `bgmvol-${config.bgmVolume.toFixed(2)}-duck-${config.bgmDuck.toFixed(2)}-voice-${config.voiceDuck.toFixed(2)}`;
      const sfxControlScene = SceneSchema.parse({ ...scene, sfxCues: [] });
      const controlProps = { storyboard: board(sfxControlScene, config.bgmDuck, config.voiceDuck, config.bgmVolume, false) };
      const controlComposition = await selectComposition({ serveUrl, id: 'ExplainerVideo', inputProps: controlProps, browserExecutable });
      const controlRaw = join(temp, `${label}-sfx-off-raw.mp4`);
      const controlOutput = join(outDir, `V1.9.0_16-9_rate--4_${label}-sfx-off.mp4`);
      await renderMedia({ composition: controlComposition, serveUrl, inputProps: controlProps, browserExecutable, codec: 'h264', outputLocation: controlRaw, concurrency: 2, logLevel: 'error' });
      run('ffmpeg', ['-v', 'error', '-y', '-i', controlRaw, '-map', '0:v:0', '-map', '0:a:0', '-c:v', 'copy', '-af', FINAL_AUDIO_LIMITER_FILTER, '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', controlOutput]);
      sfxControlPaths[label] = controlOutput;
    }
    const inputs: Record<string, string> = {
      defaultMix: join(outDir, 'V1.9.0_16-9_rate--4_mix.mp4'),
      voiceOnly: join(outDir, 'V1.9.0_16-9_rate--4_voice-only.mp4'),
      bgmOff: join(outDir, 'V1.9.0_16-9_rate--4_bgm-off.mp4'),
    };
    for (const key of ['defaultMix', 'voiceOnly', 'bgmOff']) assert.ok(existsSync(inputs[key]!), `baseline artifact ${inputs[key]} exists`);
    const asrOutput: Record<string, unknown> = {};
    for (const [label, path] of Object.entries({ ...inputs, ...variants })) {
      const wav = join(temp, `${label}.wav`);
      run('ffmpeg', ['-v', 'error', '-y', '-i', path, '-ss', '0', '-t', '8.4', '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', wav]);
      try {
        const recognize = async (mode: 'dictation' | 'forced' | 'choices') => {
          const json = join(temp, `${label}-${mode}.json`);
          run('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', psRecognize, '-InputWav', wav, '-OutputJson', json, ...(mode === 'forced' || mode === 'choices' ? ['-ExpectedPhrase', expectedFirstLine] : []), ...(mode === 'choices' ? ['-AlternativePhrase', alternativeLine] : [])]);
          const result = JSON.parse((await readFile(json, 'utf8')).replace(/^\uFEFF/u, '')) as Record<string, unknown>;
          return { ...result, expectedCharacterCoverage: coverage(expectedFirstLine, String(result.text ?? '')) };
        };
        asrOutput[label] = { dictation: await recognize('dictation'), forcedPhrase: await recognize('forced'), twoChoice: await recognize('choices') };
      } catch (error) {
        asrOutput[label] = { unavailable: true, reason: String(error) };
      }
    }
    const defaultResult = (asrOutput.defaultMix as any)?.twoChoice, voiceResult = (asrOutput.voiceOnly as any)?.twoChoice;
    const bgmOffPath = join(outDir, 'V1.9.0_16-9_rate--4_bgm-off.mp4');
    const decodeAudio = (file: string) => execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:a:0', '-f', 'f32le', '-acodec', 'pcm_f32le', '-ac', '1', '-ar', String(sampleRate), 'pipe:1'], { windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
    const windowDelta = (left: Buffer, right: Buffer, startSeconds: number, durationSeconds: number) => {
      const first = Math.floor(startSeconds * sampleRate), end = Math.min(left.length / 4, right.length / 4, Math.ceil((startSeconds + durationSeconds) * sampleRate));
      let sum = 0; for (let i = first; i < end; i += 1) sum += (left.readFloatLE(i * 4) - right.readFloatLE(i * 4)) ** 2;
      return end > first ? Math.sqrt(sum / (end - first)) : 0;
    };
    const mutedBgm = decodeAudio(bgmOffPath);
    const failures: string[] = [];
    const cueAudibility = configs.map(config => {
      const label = `bgmvol-${config.bgmVolume.toFixed(2)}-duck-${config.bgmDuck.toFixed(2)}-voice-${config.voiceDuck.toFixed(2)}`;
      const mixed = decodeAudio(variants[label]!);
      const off = decodeAudio(sfxControlPaths[label]!);
      const windows = scene.sfxCues!.map(cue => {
        const start = resolveVisualBeatTimeline(scene, fps).find(beat => beat.id === cue.beatRef)!.startFrame / fps + cue.offsetSeconds;
        const delta = windowDelta(mixed, off, start + .1, .18);
        if (delta <= .0015) failures.push(`${label} ${cue.cueId} SFX-on/off RMS delta ${delta.toFixed(5)} <= 0.0015`);
        return { cueId: cue.cueId, beatRef: cue.beatRef, cueStartSeconds: start, sfxOnVsMatchedSfxOffWindowRms: delta };
      });
      const mixPeak = peak(mixed);
      if (mixPeak >= .96) failures.push(`${label} encoded peak ${mixPeak.toFixed(4)} >= 0.96`);
      return { config, label, peak: mixPeak, sfxOffSha256: sha256(sfxControlPaths[label]!), windows };
    });
    const sweep = configs.map((config, index) => {
      const label = `bgmvol-${config.bgmVolume.toFixed(2)}-duck-${config.bgmDuck.toFixed(2)}-voice-${config.voiceDuck.toFixed(2)}`;
      const candidate = (asrOutput[label] as any)?.twoChoice;
      const forcedPhrase = (asrOutput[label] as any)?.forcedPhrase;
      const dictation = (asrOutput[label] as any)?.dictation;
      const bedDelta = windowDelta(decodeAudio(variants[label]!), mutedBgm, 0, 8.4);
      const cueReport = cueAudibility[index]!;
      return { config, label, recognizedText: candidate?.text ?? '', dictationText: dictation?.text ?? '', forcedPhraseText: forcedPhrase?.text ?? '', confidence: Number(candidate?.confidence ?? 0), expectedCharacterCoverage: Number(candidate?.expectedCharacterCoverage ?? 0), mixVsBgmMutedControlDeltaRms: bedDelta, exactExpectedPhrase: normalize(String(candidate?.text ?? '')) === normalize(expectedFirstLine), candidateSha256: sha256(variants[label]!), cueControl: cueReport };
    });
    const passing = sweep.filter(item => item.exactExpectedPhrase && item.confidence >= .5 && item.mixVsBgmMutedControlDeltaRms > .001);
    passing.sort((a, b) => b.config.bgmVolume - a.config.bgmVolume);
    const metrics = {
      expectedText: expectedFirstLine, sourceNarration: lines[0], segment: { startSeconds: 0, durationSeconds: 8.4 },
      recognizer: defaultResult?.recognizer ?? voiceResult?.recognizer ?? 'unavailable',
      results: asrOutput,
      sweep: sweep.map(item => ({ ...item, confidenceDeltaVsDefaultMix: item.confidence - Number(defaultResult?.confidence ?? 0) })),
      lowestPassingConfig: passing[0]?.config ?? null,
      failures,
      defaultMixSha256: sha256(inputs.defaultMix), voiceOnlySha256: sha256(inputs.voiceOnly), bgmMutedSha256: sha256(bgmOffPath),
      limiter: FINAL_AUDIO_LIMITER_FILTER,
      note: 'Offline Windows zh-CN SpeechRecognitionEngine comparison includes free dictation, forced phrase and a two-choice grammar (expected first line vs alternative second line). Exact phrase identification under two-choice grammar is a repeatable ASR proxy, not a human listening test. The bed is a synthetic chord loop.'
    };
    await writeFile(join(reportDir, 'sfx-bgmduck-asr-summary.json'), JSON.stringify(metrics, null, 2), 'utf8');
    if ((asrOutput.defaultMix as any)?.unavailable || (asrOutput.voiceOnly as any)?.unavailable || (asrOutput.bgmOff as any)?.unavailable || sweep.some(item => (asrOutput[item.label] as any)?.unavailable)) {
      console.log(JSON.stringify({ ...metrics, status: 'ASR unavailable; evidence saved without pass claim' }));
      return;
    }
    if (!passing.length || failures.length) throw new Error(`ASR/duck mix failures (summary saved): ${[...failures, ...(passing.length ? [] : ['no config identifies exact phrase at confidence >=0.5 with audible BGM'])].join('; ')}`);
    console.log(JSON.stringify(metrics));
  } finally {
    await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

void main().catch(error => { console.error(error); process.exitCode = 1; });
