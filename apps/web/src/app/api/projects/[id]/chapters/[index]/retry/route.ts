import { after, NextResponse } from 'next/server';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { db } from '@/lib/db';
import { getProjectLock, projectLockedResponse } from '@/lib/project-lock';
import { processProject } from '@/lib/pipeline';
import { retryStoryboardChapter, storyboardingChapterLayout } from '@/lib/retry-policy';

export const runtime = 'nodejs';

const busyProjectStatuses = ['created', 'extracting', 'analyzing', 'storyboarding', 'generating_audio', 'rendering', 'encoding'];

/**
 * #340 章节级失效重试：把 storyboard checkpoint 前缀回退到第 index 章之前的批边界并重跑该章
 * （复用 pipeline 既有 per-chapter 恢复路径）。依赖变化（如 preserve 模式幻灯片资产被移除）
 * 会让引用它的 checkpoint 前缀失效重做，不静默复用坏产物。
 *
 * 幂等：同参数连续两次调用，第二次因项目已有活动任务被拒（409），不产生第二个 job、不重复截断；
 * 并发调用由 project.status CAS 收敛为一次。
 */
export async function POST(_request: Request, { params }: { params: Promise<{ id: string; index: string }> }) {
  const { id, index: indexParam } = await params;
  const chapter = Number.parseInt(indexParam, 10);
  if (!Number.isInteger(chapter) || chapter < 1) return NextResponse.json({ error: '章节序号无效' }, { status: 400 });
  const lock = await getProjectLock(id);
  if (!lock.exists) return NextResponse.json({ error: '项目不存在' }, { status: 404 });
  if (lock.locked) return projectLockedResponse(lock.reason);
  const project = await db.project.findUnique({ where: { id } });
  if (!project) return NextResponse.json({ error: '项目不存在' }, { status: 404 });
  if (project.sourceText.trim().length < 30) return NextResponse.json({ error: '项目还没有可用资料文本，请先从头重新执行' }, { status: 409 });

  let projectAssets: { path: string; name?: string }[] = [];
  try { projectAssets = JSON.parse(project.assetsJson || '[]') as { path: string; name?: string }[]; } catch { projectAssets = []; }
  const slideAssets = projectAssets.filter(asset => /^slide-\d+\.png$/i.test(asset.name ?? asset.path));
  const { chapters, boundaries } = storyboardingChapterLayout({
    name: project.name,
    sourceText: project.sourceText,
    importMode: project.importMode,
    sourcePath: project.sourcePath,
    slideAssetCount: slideAssets.length,
  });
  if (chapter > chapters.length) return NextResponse.json({ error: `章节超出范围（共 ${chapters.length} 章）` }, { status: 400 });

  const checkpointPath = resolve(process.cwd(), '../../data/projects', id, 'storyboard-checkpoint.json');
  const assetPaths = new Set(projectAssets.map(asset => asset.path));
  const result = await retryStoryboardChapter({
    readCheckpoint: () => readFile(checkpointPath, 'utf8').catch(() => null),
    writeCheckpoint: async text => {
      await mkdir(dirname(checkpointPath), { recursive: true });
      await writeFile(`${checkpointPath}.tmp`, text, 'utf8');
      await rename(`${checkpointPath}.tmp`, checkpointPath);
    },
    removeCheckpoint: () => rm(checkpointPath, { force: true }),
    hasActiveRun: async () => lock.locked,
    // 依赖校验：checkpoint 引用的幻灯片资产已被移除时，从该章起前缀失效重做。
    sceneArtifactOk: scene => {
      const item = scene as { type?: string; visual?: { src?: unknown } };
      if (item.type !== 'media' || typeof item.visual?.src !== 'string') return true;
      return assetPaths.has(item.visual.src);
    },
    queueRun: async () => {
      const latest = await db.job.findFirst({ where: { projectId: id, kind: 'storyboard' }, orderBy: { createdAt: 'desc' } });
      const created = await db.$transaction(async tx => {
        const claimed = await tx.project.updateMany({ where: { id, status: { notIn: busyProjectStatuses } }, data: { status: 'storyboarding' } });
        if (!claimed.count) return null;
        return tx.job.create({ data: { projectId: id, kind: 'storyboard', status: 'queued', stage: 'storyboarding', attempt: (latest?.attempt ?? 0) + 1 } });
      });
      return created ? { jobId: created.id } : null;
    },
  }, { chapter, boundaries });
  if (result.status === 202) after(async () => { await processProject(id, 'storyboarding'); });
  return NextResponse.json(result.body, { status: result.status });
}
