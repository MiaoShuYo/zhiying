import { NextResponse } from 'next/server';
import { db } from '@/lib/db';
import {
  InvalidTransitionError,
  assertTransition,
  isPausableKind,
  jobSummary,
  pauseUnsupportedMessage,
} from '@/lib/task-state';

export const runtime = 'nodejs';

/**
 * #339: request a cooperative pause.
 *
 * The API only records the intent (`running → pausing`); the render worker /
 * tts loop reports the real `paused` at its next safe boundary together with a
 * progress snapshot. A CAS keeps two clicks (or a race with cancellation) from
 * writing two transitions.
 */
export async function POST(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const job = await db.job.findUnique({ where: { id }, select: { id: true, kind: true, status: true } });
  if (!job) return NextResponse.json({ ok: false, error: '任务不存在', code: 'not_found' }, { status: 404 });

  if (!isPausableKind(job.kind)) {
    return NextResponse.json({ ok: false, error: pauseUnsupportedMessage(job.kind), code: 'pause_not_supported' }, { status: 409 });
  }

  try {
    assertTransition(job.status, 'pausing');
  } catch (error) {
    if (error instanceof InvalidTransitionError) return NextResponse.json({ ok: false, error: error.message, code: error.code }, { status: 409 });
    throw error;
  }

  const changed = await db.job.updateMany({ where: { id, status: 'running' }, data: { status: 'pausing' } });
  if (!changed.count) {
    // Lost a race with cancellation/completion: report the transition honestly instead of a fake ok.
    const latest = await db.job.findUnique({ where: { id }, select: { id: true, kind: true, status: true, stage: true, progress: true } });
    if (!latest) return NextResponse.json({ ok: false, error: '任务不存在', code: 'not_found' }, { status: 404 });
    return NextResponse.json(
      { ok: false, error: `任务当前状态为「${latest.status}」，不能暂停`, code: 'invalid_transition' },
      { status: 409 },
    );
  }

  const updated = await db.job.findUniqueOrThrow({ where: { id }, select: { id: true, kind: true, status: true, stage: true, progress: true } });
  return NextResponse.json({ ok: true, job: jobSummary(updated) });
}
