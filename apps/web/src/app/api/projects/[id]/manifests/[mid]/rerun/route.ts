import { after } from 'next/server';
import { db } from '@/lib/db';
import { getProjectLock, projectLockedResponse } from '@/lib/project-lock';
import { diffManifest, readManifest } from '@/lib/manifest-store';
import { manifestErrorResponse } from '@/lib/manifest-http';
import { buildManifestParams, currentManifestConfig } from '@/lib/manifest-capture';
import { rerunTargetFor, snapshotOriginalStoryboard } from '@/lib/manifest-rerun';
import { processProject, regenerateScene } from '@/lib/pipeline';
import { readImportSettings } from '@/lib/brand-kit-pending';

export const runtime = 'nodejs';

/**
 * POST：按 manifest 发起重跑（#373）。
 *
 * - 先回差异清单（模型/提示词/参数/来源四类逐项对照）；
 * - `dryRun` 省略或 true：只出差异，零副作用；显式 `dryRun:false` 才执行；
 * - 执行前原成片先快照到新路径（失败不覆盖原成片的兜底证据；pipeline 本身也只在成功时提交）；
 * - extract/storyboard → 202 异步任务链（与 retry 路由同构）；scene → 同步重生成（与
 *   scenes/[sceneId]/regenerate 同构），失败 400 且原成片不动。
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string; mid: string }> }) {
  const { id, mid } = await params;

  let dryRun = true;
  const raw = await request.text().catch(() => '');
  if (raw.trim()) {
    let body: { dryRun?: unknown };
    try {
      body = JSON.parse(raw) as { dryRun?: unknown };
    } catch {
      return Response.json({ error: '请求内容不是有效 JSON', code: 'invalid_input' }, { status: 400 });
    }
    if (body.dryRun !== undefined) {
      if (typeof body.dryRun !== 'boolean') {
        return Response.json({ error: 'dryRun 必须是布尔值', code: 'invalid_input' }, { status: 400 });
      }
      dryRun = body.dryRun;
    }
  }

  const lock = await getProjectLock(id);
  if (!lock.exists) return Response.json({ error: '项目不存在', code: 'not_found' }, { status: 404 });

  try {
    const manifest = await readManifest(mid);
    // 跨项目读取按不存在处理：不得借 rerun 触发别的项目。
    if (!manifest || manifest.projectId !== id) {
      return Response.json({ error: `manifest 不存在：${mid}`, code: 'not_found' }, { status: 404 });
    }
    const project = await db.project.findUnique({ where: { id } });
    if (!project) return Response.json({ error: '项目不存在', code: 'not_found' }, { status: 404 });

    const settings = await readImportSettings(id);
    const current = currentManifestConfig({
      sourceText: project.sourceText,
      params: buildManifestParams({ settings, project }),
    });
    const diff = diffManifest(manifest, current);
    const target = rerunTargetFor(manifest);

    // 差异先行：dryRun（默认）只回差异，零副作用。
    if (dryRun) {
      return Response.json({ dryRun: true, executed: false, diff, target });
    }
    if (!target) {
      return Response.json(
        { error: `该 manifest 的阶段（${manifest.stage}）不支持重跑`, code: 'rerun_unsupported', diff },
        { status: 409 },
      );
    }
    if (lock.locked) return projectLockedResponse(lock.reason);

    // 执行前把原成片快照到新路径：失败不覆盖原成片（兜底证据，QA 可断言）。
    const snapshot = await snapshotOriginalStoryboard({
      projectId: id,
      manifestId: mid,
      storyboardJson: project.storyboardJson,
    });

    if (target.kind === 'scene') {
      // 场景级：同步重生成（与既有 scenes/[sceneId]/regenerate 同构），成功才落库。
      const job = await db.job.create({ data: { projectId: id, kind: 'scene-regenerate', sceneId: target.sceneId, status: 'running', stage: 'storyboarding' } });
      try {
        const storyboard = await regenerateScene(id, target.sceneId);
        await db.job.update({ where: { id: job.id }, data: { status: 'completed', stage: 'awaiting_review' } });
        return Response.json({
          dryRun: false,
          executed: true,
          diff,
          target,
          snapshot,
          rerun: { jobId: job.id, kind: 'scene', status: 'completed' },
          storyboard,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : '场景重生成失败';
        await db.job.update({ where: { id: job.id }, data: { status: 'failed', stage: 'storyboarding', error: message } });
        return Response.json(
          { dryRun: false, executed: true, diff, target, snapshot, rerun: { jobId: job.id, kind: 'scene', status: 'failed', error: message }, error: message },
          { status: 400 },
        );
      }
    }

    // extract / storyboard：异步任务链（与 retry 路由同构），成功才覆盖原成片。
    const stage = target.kind === 'extract' ? 'extracting' : 'storyboarding';
    const job = await db.job.create({ data: { projectId: id, kind: 'storyboard', status: 'queued', stage } });
    await db.project.update({ where: { id }, data: { status: stage } });
    after(async () => processProject(id, stage));
    return Response.json(
      { dryRun: false, executed: true, diff, target, snapshot, rerun: { jobId: job.id, kind: 'storyboard', stage, status: 'queued' } },
      { status: 202 },
    );
  } catch (error) {
    return manifestErrorResponse(error, '重跑生成记录失败');
  }
}
