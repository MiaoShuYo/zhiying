import { after } from 'next/server';
import { db } from '@/lib/db';
import { isReviewAction } from '@/lib/review-state';
import { deriveReviewState, readReviewStore, resolveReview } from '@/lib/review-gate';
import { processProject, type ProjectStage } from '@/lib/pipeline';

export const runtime = 'nodejs';

async function projectExists(id: string): Promise<boolean> {
  return Boolean(await db.project.findUnique({ where: { id }, select: { id: true } }));
}

/** GET /api/projects/{id}/review：横幅数据源（none/awaiting/approved/rejected）。 */
export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!(await projectExists(id))) return Response.json({ error: '项目不存在' }, { status: 404 });
  return Response.json(deriveReviewState(await readReviewStore(id)));
}

/**
 * POST /api/projects/{id}/review：批准/拒绝/修改并继续（仅 awaiting 可动作）。
 * 批准与任务续跑是同一原子决定：任务迁移成功才落记录，失败原样返回 409 不留中间态。
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!(await projectExists(id))) return Response.json({ error: '项目不存在' }, { status: 404 });
  let body: { action?: unknown; note?: unknown };
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: '请求体必须是 JSON', code: 'invalid_body' }, { status: 400 });
  }
  if (!isReviewAction(body.action)) {
    return Response.json({ error: 'action 必须是 approve、reject 或 modify', code: 'invalid_action' }, { status: 400 });
  }
  const result = await resolveReview(id, body.action, body.note);
  if (!result.ok) return Response.json({ error: result.error, code: result.code }, { status: result.status });
  // 原子续跑：分镜任务被本节点挂起时，批准即由后端重新进入任务链（前端只刷 GET）。
  if (result.resumedJob?.kind === 'storyboard') {
    const stage = result.resumedJob.stage as ProjectStage;
    after(() => processProject(id, stage));
  }
  return Response.json({ ok: true, status: result.state.status, record: result.record });
}
