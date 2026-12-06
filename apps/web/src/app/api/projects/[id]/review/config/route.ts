import { db } from '@/lib/db';
import { readReviewStore, setReviewNodes } from '@/lib/review-gate';

export const runtime = 'nodejs';

async function projectExists(id: string): Promise<boolean> {
  return Boolean(await db.project.findUnique({ where: { id }, select: { id: true } }));
}

/** GET：当前四节点开关（QA/配置面板用）。 */
export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!(await projectExists(id))) return Response.json({ error: '项目不存在' }, { status: 404 });
  const store = await readReviewStore(id);
  return Response.json({ nodes: store.nodes });
}

/** PUT：更新节点开关（严格校验：未知节点/非布尔 → 400，不静默剥离）。 */
export async function PUT(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!(await projectExists(id))) return Response.json({ error: '项目不存在' }, { status: 404 });
  let body: { nodes?: unknown };
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: '请求体必须是 JSON', code: 'invalid_body' }, { status: 400 });
  }
  const result = await setReviewNodes(id, body.nodes);
  if (!result.ok) return Response.json({ error: result.error, code: 'invalid_nodes' }, { status: 400 });
  return Response.json({ ok: true, nodes: result.nodes });
}
