#!/usr/bin/env node
/**
 * #470 体验项目示例包制备（开发期一次性运行，产物随仓库/安装包分发）。
 *
 * 生成 assets/demo/：
 *   images/bg-{1,2,3}.png  自制几何渐变图（sharp 栅格化自绘 SVG，CC0-1.0 等同授权）
 *   audio/demo-{1,2,3}.wav Windows 内置 SAPI（zh-CN Huihui）一次性离线合成——
 *                           不使用用户录音、不使用任何参考音色（运行期零模型依赖）
 *   storyboard.json        3 场景分镜（visual.src 用 {{PROJECT_ID}} 占位，打开副本时改写）
 *   demo.json              元数据 + 缺件清单（GET /api/demo 消费）
 *   LICENSE.json           素材许可登记（issue 要求）
 *
 * 用法：node scripts/make-demo-assets.mjs
 */
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { closeSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEMO_ROOT = join(REPO_ROOT, 'assets', 'demo');
const IMAGE_DIR = join(DEMO_ROOT, 'images');
const AUDIO_DIR = join(DEMO_ROOT, 'audio');
const PROJECT_ID_TOKEN = 'demo-placeholder'; // 必须匹配 StoryboardSchema 的 [A-Za-z0-9_-]+ 素材路径正则

/** 三段原创旁白（约 30 秒 3 场景；不含任何导入资料或用户内容）。 */
const SCENES = [
  { id: 'demo-scene-1', title: '开篇', narration: '欢迎打开知影体验项目。三步了解本地知识视频的制作流程。', svg: gradientSvg('#0f2b46', '#1f6feb', 'circles') },
  { id: 'demo-scene-2', title: '编辑', narration: '在这里，你可以修改标题、调整画面文字，并且实时预览每一次改动。', svg: gradientSvg('#0b3d33', '#2ea043', 'grid') },
  { id: 'demo-scene-3', title: '导出', narration: '完成后用本地渲染导出清晰视频，全程不联网，也不依赖任何模型。', svg: gradientSvg('#4a2511', '#d29922', 'arcs') },
];

function gradientSvg(from, to, pattern) {
  const decor = {
    circles: `<circle cx="260" cy="200" r="150" fill="#ffffff" opacity="0.10"/><circle cx="1020" cy="520" r="220" fill="#ffffff" opacity="0.07"/><circle cx="760" cy="140" r="90" fill="#ffffff" opacity="0.12"/>`,
    grid: `<g stroke="#ffffff" stroke-opacity="0.10" stroke-width="2">${Array.from({ length: 9 }, (_, i) => `<line x1="${i * 160}" y1="0" x2="${i * 160}" y2="720"/>`).join('')}${Array.from({ length: 5 }, (_, i) => `<line x1="0" y1="${i * 180}" x2="1280" y2="${i * 180}"/>`).join('')}</g><rect x="440" y="260" width="400" height="200" rx="24" fill="#ffffff" opacity="0.14"/>`,
    arcs: `<path d="M0 560 Q 640 300 1280 560" stroke="#ffffff" stroke-opacity="0.16" stroke-width="10" fill="none"/><path d="M0 640 Q 640 420 1280 640" stroke="#ffffff" stroke-opacity="0.08" stroke-width="6" fill="none"/><circle cx="640" cy="240" r="120" fill="#ffffff" opacity="0.12"/>`,
  }[pattern];
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720" viewBox="0 0 1280 720"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${from}"/><stop offset="1" stop-color="${to}"/></linearGradient></defs><rect width="1280" height="720" fill="url(#g)"/>${decor}</svg>`;
}

function requireFromWeb(specifier) {
  const require = createRequire(join(REPO_ROOT, 'apps', 'web', 'package.json'));
  return require(specifier);
}

function generateImage(svg, target) {
  const sharp = requireFromWeb('sharp');
  return sharp(Buffer.from(svg)).png({ compressionLevel: 9 }).toFile(target);
}

/** Windows SAPI 中文语音一次性合成；文本/路径走环境变量避免命令行编码问题。 */
function synthesizeSpeech(text, target) {
  const ps = [
    'Add-Type -AssemblyName System.Speech',
    '$s = New-Object System.Speech.Synthesis.SpeechSynthesizer',
    '$zh = $s.GetInstalledVoices() | Where-Object { $_.VoiceInfo.Culture.Name -eq "zh-CN" } | Select-Object -First 1',
    'if ($null -eq $zh) { Write-Error "本机没有 zh-CN 语音"; exit 3 }',
    '$s.SelectVoice($zh.VoiceInfo.Name)',
    '$s.Rate = 0',
    '$s.SetOutputToWaveFile($env:DEMO_OUT)',
    '$s.Speak($env:DEMO_TEXT)',
    '$s.Dispose()',
    'exit 0',
  ].join('; ');
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
    encoding: 'utf8',
    env: { ...process.env, DEMO_TEXT: text, DEMO_OUT: target },
    timeout: 60_000,
    windowsHide: true,
  });
  if (result.status !== 0) {
    throw new Error(`SAPI 合成失败（exit ${result.status}）：${result.stderr || result.stdout || '未知错误'}`);
  }
}

function readWavInfo(path) {
  // 解析 RIFF chunk：定位 fmt（采样率/位深）与 data（字节数），不假设 44 字节定长头。
  const size = statSync(path).size;
  const fd = openSync(path, 'r');
  try {
    const buffer = Buffer.alloc(Math.min(size, 65_536));
    readSync(fd, buffer, 0, buffer.length, 0);
    if (buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') {
      throw new Error(`不是 WAV 文件：${path}`);
    }
    let offset = 12;
    let sampleRate = 0;
    let bits = 16;
    let dataBytes = 0;
    while (offset + 8 <= buffer.length) {
      const id = buffer.toString('ascii', offset, offset + 4);
      const length = buffer.readUInt32LE(offset + 4);
      if (id === 'fmt ') {
        sampleRate = buffer.readUInt32LE(offset + 12);
        bits = buffer.readUInt16LE(offset + 22);
      } else if (id === 'data') {
        dataBytes = Math.min(length, size - (offset + 8));
        break;
      }
      offset += 8 + length + (length % 2);
    }
    const seconds = sampleRate > 0 && bits > 0 ? dataBytes / (sampleRate * (bits / 8)) : 0;
    return { seconds: Math.round(seconds * 1000) / 1000, sampleRate, bits };
  } finally {
    closeSync(fd);
  }
}

/** 按标点切字幕，分组为每场最多 2 条 cue，按字数比例铺在 [0.2, audio-0.2]。 */
function buildSubtitleCues(narration, audioDuration) {
  const segments = narration.split(/[，。、；]/).map(part => part.trim()).filter(Boolean);
  const groups = segments.length > 2 ? [[segments[0], segments[1]].join('，'), segments.slice(2).join('')] : [segments.join('，')];
  const totalChars = groups.reduce((sum, group) => sum + group.length, 0) || 1;
  const usable = Math.max(1, audioDuration - 0.4);
  let cursor = 0.2;
  return groups.map(group => {
    const share = (group.length / totalChars) * usable;
    const start = Math.round(cursor * 1000) / 1000;
    cursor += share;
    const end = Math.round(Math.min(cursor, 0.2 + usable) * 1000) / 1000;
    return { text: group, start, end: Math.max(end, start + 0.3) };
  }).filter(cue => cue.text.length > 0);
}

async function main() {
  rmSync(DEMO_ROOT, { recursive: true, force: true });
  mkdirSync(IMAGE_DIR, { recursive: true });
  mkdirSync(AUDIO_DIR, { recursive: true });

  const files = ['storyboard.json', 'LICENSE.json'];
  for (const [index, scene] of SCENES.entries()) {
    const n = index + 1;
    const image = join(IMAGE_DIR, `bg-${n}.png`);
    await generateImage(scene.svg, image);
    files.push(`images/bg-${n}.png`);

    const audio = join(AUDIO_DIR, `demo-${n}.wav`);
    synthesizeSpeech(scene.narration, audio);
    files.push(`audio/demo-${n}.wav`);
  }

  const scenes = SCENES.map((scene, index) => {
    const n = index + 1;
    const info = readWavInfo(join(AUDIO_DIR, `demo-${n}.wav`));
    const duration = Math.max(12, Math.ceil(info.seconds) + 1);
    return {
      id: scene.id,
      type: 'media',
      title: scene.title,
      narration: scene.narration,
      duration,
      audioSrc: `audio/demo-${n}.wav`,
      audioDuration: info.seconds,
      subtitleCues: buildSubtitleCues(scene.narration, info.seconds),
      visual: { src: `projects/${PROJECT_ID_TOKEN}/assets/bg-${n}.png`, fullBleed: true },
    };
  });
  const durationSeconds = scenes.reduce((sum, scene) => sum + scene.duration, 0);

  const storyboard = {
    title: '体验项目',
    aspectRatio: '16:9',
    styleId: 'minimal-tech',
    transition: 'fade',
    bgmEnabled: false,
    durationTarget: durationSeconds,
    subtitles: { enabled: true },
    scenes,
  };

  const license = {
    schemaVersion: 1,
    registry: 'assets/demo/LICENSE.json',
    notice: '体验项目示例素材许可登记；全部素材为自制或一次性离线合成，不含用户录音、参考音色或第三方受版权保护内容。',
    assets: [
      { path: 'images/bg-{1,2,3}.png', kind: 'image', origin: '本仓库 scripts/make-demo-assets.mjs 自绘 SVG 栅格化', license: 'CC0-1.0（等同授权，知影项目）', generatedAt: new Date().toISOString() },
      { path: 'audio/demo-{1,2,3}.wav', kind: 'narration', origin: 'Windows 内置 Microsoft zh-CN 语音（SAPI）一次性离线合成，文本为项目原创', license: '随应用分发的合成语音；不含用户录音或参考音色', generatedAt: new Date().toISOString() },
      { path: 'storyboard.json', kind: 'storyboard', origin: '项目原创分镜/字幕', license: 'CC0-1.0（等同授权，知影项目）', generatedAt: new Date().toISOString() },
    ],
  };

  const demo = {
    schemaVersion: 1,
    name: '体验项目',
    sceneCount: scenes.length,
    durationSeconds,
    license: {
      images: '自制几何图形（CC0-1.0 等同授权）',
      narration: 'SAPI zh-CN 离线一次性合成（无用户录音/参考音色）',
      registry: 'assets/demo/LICENSE.json',
    },
    files,
  };

  writeFileSync(join(DEMO_ROOT, 'storyboard.json'), `${JSON.stringify(storyboard, null, 2)}\n`, 'utf8');
  writeFileSync(join(DEMO_ROOT, 'LICENSE.json'), `${JSON.stringify(license, null, 2)}\n`, 'utf8');
  writeFileSync(join(DEMO_ROOT, 'demo.json'), `${JSON.stringify(demo, null, 2)}\n`, 'utf8');

  const digests = {};
  for (const file of files) {
    const path = join(DEMO_ROOT, file);
    digests[file] = createHash('sha256').update(readFileSync(path)).digest('hex');
  }
  console.log(`demo assets ready: ${files.length + 1} files, duration=${durationSeconds}s`);
  console.log(JSON.stringify(digests, null, 2));
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
