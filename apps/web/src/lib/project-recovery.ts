import { readFile, unlink } from 'node:fs/promises';
import { resolve } from 'node:path';
import { db } from './db';
import type { ProjectStage } from './pipeline';
import { validateStoryboardCheckpoint } from './retry-policy';
import { recoverInterruptedRenderJobs } from './render-recovery';
import { ACTIVE_JOB_STATUSES } from './task-state';

const stages: ProjectStage[] = ['extracting', 'analyzing', 'storyboarding'];
// #339: a paused/pausing job still owns its project. Recovery only sweeps jobs whose
// executor disappeared (see the per-kind stale queries below); it must never release
// a project just because a task is paused.
const activeStatuses: string[] = [...ACTIVE_JOB_STATUSES];
// A synthesis run writes its job once per scene and a single scene request can
// take minutes, so only a much longer silence means the run is really gone.
const audioStaleBefore = () => new Date(Date.now() - 15 * 60_000);

/**
 * #340: 重排分镜任务前校验章节 checkpoint。文件不可解析/结构损坏时删除它（该节点失效、
 * 从头重做），让恢复走干净路径，损坏的旧文件不会被反复读到；文件正常或不存在则不动。
 */
export async function invalidateCorruptedStoryboardCheckpoint(projectId: string) {
  const file = resolve(process.cwd(), '../../data/projects', projectId, 'storyboard-checkpoint.json');
  const raw = await readFile(file, 'utf8').catch(() => null);
  if (raw === null) return false;
  let parsed: unknown = null;
  try { parsed = JSON.parse(raw); } catch { parsed = null; }
  if (validateStoryboardCheckpoint(parsed).ok) return false;
  await unlink(file).catch(() => undefined);
  return true;
}

/** Requeue pending storyboard jobs and jobs whose worker stopped heartbeating. */
export async function recoverInterruptedStoryboardJobs(projectId?: string) {
  const staleBefore = new Date(Date.now() - 45_000);
  const jobs = await db.job.findMany({
    where: {
      kind: 'storyboard',
      ...(projectId ? { projectId } : {}),
      OR: [{ status: 'queued', createdAt: { lt: staleBefore } }, { status: 'running', updatedAt: { lt: staleBefore } }],
    },
    orderBy: { createdAt: 'asc' },
  });
  const recoverable: { projectId: string; stage: ProjectStage }[] = [];
  for (const job of jobs) {
    if (!stages.includes(job.stage as ProjectStage)) continue;
    const changed = await db.job.updateMany({
      where: job.status === 'running'
        ? { id: job.id, status: 'running', updatedAt: { lt: staleBefore } }
        : { id: job.id, status: 'queued', createdAt: { lt: staleBefore } },
      data: { status: 'running', error: null, progress: null },
    });
    if (!changed.count) continue;
    await db.project.update({ where: { id: job.projectId }, data: { status: job.stage } });
    // #340: the restarted run reads its checkpoint again; sweep a corrupted file first.
    await invalidateCorruptedStoryboardCheckpoint(job.projectId);
    recoverable.push({ projectId: job.projectId, stage: job.stage as ProjectStage });
  }
  return recoverable;
}

/**
 * Fail synthesis runs whose process died. The stale job is what keeps its
 * project busy forever, and a busy project cannot be edited or regenerated at
 * all, so the run has to be closed out before anything else can recover it.
 */
export async function recoverInterruptedAudioJobs(projectId?: string) {
  const staleBefore = audioStaleBefore();
  const jobs = await db.job.findMany({ where: { kind: 'tts', ...(projectId ? { projectId } : {}), OR: [{ status: 'queued', createdAt: { lt: staleBefore } }, { status: 'running', updatedAt: { lt: staleBefore } }] } });
  let failed = 0;
  for (const job of jobs) {
    const claimed = await db.job.updateMany({
      where: job.status === 'queued' ? { id: job.id, status: 'queued', createdAt: { lt: staleBefore } } : { id: job.id, status: 'running', updatedAt: { lt: staleBefore } },
      data: { status: 'failed', stage: 'generating_audio', error: '语音生成已中断或长时间没有进展。请确认本地语音服务正在运行，然后重新生成语音。' },
    });
    failed += claimed.count;
  }
  return failed;
}

/**
 * Release projects whose status claims a running step but that have no job left.
 * Every busy status counts as locked, so without this the project can never be
 * edited, retried or re-rendered again.
 */
export async function recoverStuckProjects(projectId?: string) {
  const stuck = await db.project.findMany({
    where: { ...(projectId ? { id: projectId } : {}), status: { in: [...stages, 'generating_audio'] }, jobs: { none: { status: { in: activeStatuses } } } },
    select: { id: true, status: true, sourceText: true, storyboardJson: true },
  });
  const released: string[] = [];
  for (const project of stuck) {
    const status = project.storyboardJson ? 'awaiting_review' : project.sourceText.trim().length >= 30 ? 'awaiting_source_review' : 'failed';
    const fixed = await db.project.updateMany({ where: { id: project.id, status: project.status, jobs: { none: { status: { in: activeStatuses } } } }, data: { status } });
    if (fixed.count) released.push(project.id);
  }
  return released;
}

/** Single entry point for every interrupted long task: extraction, synthesis and rendering. */
export async function recoverInterruptedJobs(projectId?: string) {
  const render = await recoverInterruptedRenderJobs(projectId);
  await recoverInterruptedAudioJobs(projectId);
  return { restarted: await recoverInterruptedStoryboardJobs(projectId), released: await recoverStuckProjects(projectId), render };
}
