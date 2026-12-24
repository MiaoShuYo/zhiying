import { confirmBudget } from '@/lib/cost-ledger';
import { costErrorResponse } from '@/lib/cost-route-errors';

export const runtime = 'nodejs';

/** POST：超限确认 → 10 分钟续行窗口（裁决①，持久化重启有效），契约 §4/§5。 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  let note: string | undefined;
  try {
    const body: unknown = await request.json();
    if (typeof body === 'object' && body !== null && !Array.isArray(body)) {
      const candidate = (body as Record<string, unknown>).note;
      if (candidate !== undefined && typeof candidate !== 'string') {
        return Response.json({ error: 'note 必须是字符串', code: 'invalid_budget' }, { status: 400 });
      }
      note = candidate as string | undefined;
    }
  } catch {
    note = undefined; // note 可选：空请求体视为无备注
  }
  try {
    const grant = await confirmBudget(id, note);
    return Response.json({ ok: true, grant });
  } catch (error) {
    const mapped = costErrorResponse(error);
    if (mapped) return mapped;
    throw error;
  }
}
