import { NextResponse } from 'next/server';
import { db } from '@/lib/db';
import { InvalidTransitionError, assertTransition, jobSummary } from '@/lib/task-state';

export const runtime = 'nodejs';

/**
 * #339: resume a paused job.
 *
 * `paused → running` wakes the executor that is waiting at its safe boundary
 * (render worker keeps its browser/composition; tts loop keeps its scene
 * cursor). Completed work is never redone: render reuses the segment cache and
 * tts reuses each scene's audioKey, because resume continues the same job.
 */
export async function POST(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const job = await db.job.findUnique({ where: { id }, select: { id: true, kind: true, status: true } });
  if (!job) return NextResponse.json({ ok: false, error: '任务不存在', code: 'not_found' }, { status: 404 });

  try {
    assertTransition(job.status, 'running');
  } catch (error) {
    if (error instanceof InvalidTransitionError) return NextResponse.json({ ok: false, error: error.message, code: error.code }, { status: 409 });
    throw error;
  }

  const changed = await db.job.updateMany({ where: { id, status: 'paused' }, data: { status: 'running' } });
  if (!changed.count) {
    const latest = await db.job.findUnique({ where: { id }, select: { id: true, kind: true, status: true, stage: true, progress: true } });
    if (!latest) return NextResponse.json({ ok: false, error: '任务不存在', code: 'not_found' }, { status: 404 });
    return NextResponse.json(
      { ok: false, error: `任务当前状态为「${latest.status}」，不能恢复`, code: 'invalid_transition' },
      { status: 409 },
    );
  }

  const updated = await db.job.findUniqueOrThrow({ where: { id }, select: { id: true, kind: true, status: true, stage: true, progress: true } });
  return NextResponse.json({ ok: true, job: jobSummary(updated) });
}
