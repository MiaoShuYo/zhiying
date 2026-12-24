import { db } from '@/lib/db';
import { NotFoundError, setBudget, type SetBudgetInput } from '@/lib/cost-ledger';
import { costErrorResponse } from '@/lib/cost-route-errors';

export const runtime = 'nodejs';

/** PUT：设置/清除预算（limitUsd:null=清除），落 BudgetEvent(kind=set) 并作废续行窗口，契约 §4/§5。 */
export async function PUT(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: '请求体必须是 JSON', code: 'invalid_budget' }, { status: 400 });
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return Response.json({ error: '请求体必须是 JSON 对象', code: 'invalid_budget' }, { status: 400 });
  }
  const record = body as Record<string, unknown>;
  const input: SetBudgetInput = { limitUsd: record.limitUsd as number | null };
  if (record.currency !== undefined) {
    if (typeof record.currency !== 'string') return Response.json({ error: 'currency 必须是字符串', code: 'invalid_budget' }, { status: 400 });
    input.currency = record.currency;
  }
  if (record.strategy !== undefined) {
    if (typeof record.strategy !== 'string') return Response.json({ error: 'strategy 必须是字符串', code: 'invalid_budget' }, { status: 400 });
    input.strategy = record.strategy as 'stop' | 'confirm';
  }
  try {
    if (!(await db.project.findUnique({ where: { id }, select: { id: true } }))) throw new NotFoundError();
    const budget = await setBudget(id, input);
    return Response.json({ ok: true, budget });
  } catch (error) {
    const mapped = costErrorResponse(error);
    if (mapped) return mapped;
    throw error;
  }
}
