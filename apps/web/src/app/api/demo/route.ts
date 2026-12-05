import { existsSync } from 'node:fs';
import { cp, mkdir, readFile, readdir, rm } from 'node:fs/promises';
import { delimiter, join, resolve } from 'node:path';
import { StoryboardSchema } from '@m2v/schema';
import { db } from '@/lib/db';
import { saveStoryboard } from '@/lib/pipeline';

export const runtime = 'nodejs';

/** 分镜里素材路径的占位项目段（匹配 StoryboardSchema 的 [A-Za-z0-9_-]+ 素材正则），打开副本时改写为真实 id。 */
const PROJECT_ID_TOKEN = 'demo-placeholder';

type DemoManifest = {
  schemaVersion: number;
  name: string;
  sceneCount: number;
  durationSeconds: number;
  license: Record<string, string>;
  files: string[];
};

const repoRoot = () => resolve(process.cwd(), '../..');
const demoRoot = () => join(repoRoot(), 'assets', 'demo');
const dataProjectsRoot = () => join(repoRoot(), 'data', 'projects');
const publicProjectsRoot = () => resolve(process.cwd(), 'public', 'projects');
const publicAudioRoot = () => resolve(process.cwd(), 'public', 'audio');

async function readManifest(): Promise<DemoManifest | null> {
  try {
    return JSON.parse(await readFile(join(demoRoot(), 'demo.json'), 'utf8')) as DemoManifest;
  } catch {
    return null;
  }
}

/** 示例包缺件/损坏清单：文件存在性 + 分镜 schema 完整性（GET 每次加载都验，2KB 级开销）。 */
async function missingBundleFiles(manifest: DemoManifest | null): Promise<string[]> {
  const missing: string[] = [];
  if (!existsSync(join(demoRoot(), 'demo.json'))) missing.push('assets/demo/demo.json');
  if (!manifest) return missing;
  for (const file of manifest.files ?? []) {
    if (!existsSync(join(demoRoot(), file))) missing.push(`assets/demo/${file}`);
  }
  if (existsSync(join(demoRoot(), 'storyboard.json'))) {
    try {
      const raw = JSON.parse(await readFile(join(demoRoot(), 'storyboard.json'), 'utf8'));
      if (!StoryboardSchema.safeParse(raw).success) missing.push('assets/demo/storyboard.json');
    } catch {
      missing.push('assets/demo/storyboard.json');
    }
  }
  return [...new Set(missing)];
}

/** 渲染组件检查（与 worker 相同的浏览器兜底列表）；缺件只警示不拦打开。 */
function renderCheck(): { ok: boolean; missing: string[] } {
  const missing: string[] = [];
  const executable = process.platform === 'win32' ? '.exe' : '';
  const onPath = (name: string) => (process.env.PATH ?? '').split(delimiter).some(dir => dir && existsSync(join(dir, `${name}${executable}`)));
  if (!onPath('ffmpeg')) missing.push('ffmpeg');
  if (!onPath('ffprobe')) missing.push('ffprobe');
  const browsers = [
    process.env.REMOTION_BROWSER_EXECUTABLE,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  ].filter((path): path is string => Boolean(path));
  const browserOnPath = ['google-chrome', 'chromium', 'chromium-browser'].some(onPath);
  if (!browserOnPath && !browsers.some(path => existsSync(path))) missing.push('chrome/edge');
  return { ok: missing.length === 0, missing };
}

/** GET /api/demo：首页按钮可用性 + 缺件清单 + 示例元数据 + 渲染组件警示。 */
export async function GET() {
  const manifest = await readManifest();
  const missing = await missingBundleFiles(manifest);
  return Response.json({
    available: missing.length === 0,
    missing,
    demo: manifest
      ? { name: manifest.name, sceneCount: manifest.sceneCount, durationSeconds: manifest.durationSeconds, license: manifest.license }
      : null,
    render: renderCheck(),
  });
}

function missingResponse(missing: string[], detail: string): Response {
  return Response.json(
    { error: `体验项目示例包不可用：${detail}（${missing.join('、')}）。请重新安装或修复安装文件后重试。`, code: 'demo_missing', missing },
    { status: 422 },
  );
}

/**
 * POST /api/demo/open：复制示例为独立可编辑项目。
 * 校验在建项目之前完成（缺件/分镜损坏零副作用）；建项目后的任何失败整体回滚，
 * 不留下半成品项目、资源或音频文件。每次调用都是全新副本（新 ID、素材全拷贝）。
 */
export async function POST() {
  const manifest = await readManifest();
  const missing = await missingBundleFiles(manifest);
  if (missing.length > 0) return missingResponse(missing, manifest ? '示例文件缺失或损坏' : '未找到 demo.json');

  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(join(demoRoot(), 'storyboard.json'), 'utf8'));
  } catch {
    return missingResponse(['assets/demo/storyboard.json'], '示例分镜无法读取');
  }
  const parsed = StoryboardSchema.safeParse(raw);
  if (!parsed.success) {
    return missingResponse(['assets/demo/storyboard.json'], '示例分镜未通过完整性校验');
  }

  const project = await db.project.create({
    data: {
      name: manifest!.name,
      sourceText: '',
      styleId: parsed.data.styleId,
      aspectRatio: parsed.data.aspectRatio,
      importMode: 'rebuild',
      status: 'created',
    },
  });
  const id = project.id;
  const dataRoot = join(dataProjectsRoot(), id);
  const publicRoot = join(publicProjectsRoot(), id);
  try {
    // 素材独立拷贝：图片进项目资源目录，音频按项目 id 重命名（副本之间互不引用/覆盖）。
    await mkdir(join(dataRoot, 'assets'), { recursive: true });
    await mkdir(join(publicRoot, 'assets'), { recursive: true });
    for (const name of await readdir(join(demoRoot(), 'images'))) {
      await cp(join(demoRoot(), 'images', name), join(dataRoot, 'assets', name));
      await cp(join(demoRoot(), 'images', name), join(publicRoot, 'assets', name));
    }
    await mkdir(publicAudioRoot(), { recursive: true });
    for (const scene of parsed.data.scenes) {
      const match = /^audio\/demo-(\d+)\.wav$/.exec(scene.audioSrc ?? '');
      if (!match) continue;
      await cp(join(demoRoot(), 'audio', `demo-${match[1]}.wav`), join(publicAudioRoot(), `${id}-demo-${match[1]}.wav`));
    }

    // 占位段改写为真实项目 id；场景 id 按副本重写（Scene.id 是全局主键，两份副本不得共用）。
    // saveStoryboard 负责 schema 复验 + 场景行 + awaiting_review。
    const storyboard = {
      ...parsed.data,
      scenes: parsed.data.scenes.map((scene, index) => ({
        ...scene,
        id: `${id}-s${index + 1}`,
        audioSrc: scene.audioSrc ? scene.audioSrc.replace(/^audio\/demo-/, `audio/${id}-demo-`) : scene.audioSrc,
        visual: {
          ...scene.visual,
          src: typeof scene.visual.src === 'string' ? scene.visual.src.replace(`projects/${PROJECT_ID_TOKEN}/`, `projects/${id}/`) : scene.visual.src,
        },
      })),
    };
    await saveStoryboard(id, storyboard);
    return Response.json({ id, name: manifest!.name, status: 'awaiting_review' }, { status: 201 });
  } catch (error) {
    // 零残留回滚：项目（级联场景行）、已拷资源、已拷音频全部清除。
    await db.project.delete({ where: { id } }).catch(() => {});
    await rm(dataRoot, { recursive: true, force: true }).catch(() => {});
    await rm(publicRoot, { recursive: true, force: true }).catch(() => {});
    for (const scene of parsed.data.scenes) {
      const match = /^audio\/demo-(\d+)\.wav$/.exec(scene.audioSrc ?? '');
      if (match) await rm(join(publicAudioRoot(), `${id}-demo-${match[1]}.wav`), { force: true }).catch(() => {});
    }
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[demo] 打开体验项目失败 project=${id}: ${message}`);
    return Response.json({ error: `打开体验项目失败：${message}`, code: 'demo_copy_failed' }, { status: 500 });
  }
}
