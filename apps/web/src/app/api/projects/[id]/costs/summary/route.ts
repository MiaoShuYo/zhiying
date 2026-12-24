import { costSummary } from '@/lib/cost-ledger';
import { costErrorResponse } from '@/lib/cost-route-errors';

export const runtime = 'nodejs';

/** GET：项目费用汇总（三态花费、按阶段、总量），契约 §4。 */
export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  try {
    return Response.json(await costSummary(id));
  } catch (error) {
    const mapped = costErrorResponse(error);
    if (mapped) return mapped;
    throw error;
  }
}
