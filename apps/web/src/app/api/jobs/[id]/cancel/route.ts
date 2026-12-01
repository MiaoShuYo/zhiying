import { db } from '@/lib/db';
import { InvalidTransitionError, assertTransition, jobStatusLabel } from '@/lib/task-state';

export const runtime = 'nodejs';

/**
 * #339: cancellation is a state-machine transition, not an ad-hoc UPDATE.
 * `queued` can stop immediately; `running`/`paused` ask the executor to stop at
 * its next check (`cancelling`). Everything else (already cancelling, paused
 * transitions forbidden by the table, terminal states) is an explicit 409.
 */
export async function POST(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const job = await db.job.findUnique({ where: { id } });
  if (!job || job.kind !== 'render') {
    return Response.json({ ok: false, error: '渲染任务不存在', code: 'not_found' }, { status: 404 });
  }

  let target: 'cancelled' | 'cancelling';
  if (job.status === 'queued') target = 'cancelled';
  else if (job.status === 'running' || job.status === 'paused') target = 'cancelling';
  else {
    return Response.json(
      { ok: false, error: `任务当前状态为「${jobStatusLabel(job.status)}」，不能取消`, code: 'invalid_transition' },
      { status: 409 },
    );
  }

  try {
    assertTransition(job.status, target);
  } catch (error) {
    if (error instanceof InvalidTransitionError) return Response.json({ ok: false, error: error.message, code: error.code }, { status: 409 });
    throw error;
  }

  // CAS on the observed status so a concurrent completion/claim cannot be cancelled by mistake.
  const changed = await db.job.updateMany({
    where: { id, status: job.status },
    data: target === 'cancelled' ? { status: 'cancelled', stage: 'cancelled' } : { status: 'cancelling' },
  });
  if (!changed.count) {
    return Response.json({ ok: false, error: '任务状态已变化，请刷新后重试', code: 'invalid_transition' }, { status: 409 });
  }
  return Response.json(await db.job.findUnique({ where: { id } }));
}
