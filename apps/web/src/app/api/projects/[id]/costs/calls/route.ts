import { costCalls } from '@/lib/cost-ledger';
import { costErrorResponse } from '@/lib/cost-route-errors';

export const runtime = 'nodejs';

const isPositiveInt = (value: string | null) => value === null || /^[1-9]\d*$/.test(value);
/** 契约 §4：pageSize 上限 100，越界一律 400 invalid_page（不静默截断）。 */
const MAX_PAGE_SIZE = 100;

/** GET：费用明细分页（page/pageSize/stage/taskId 筛选），契约 §4。 */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const url = new URL(request.url);
  const page = url.searchParams.get('page');
  const pageSize = url.searchParams.get('pageSize');
  if (!isPositiveInt(page) || !isPositiveInt(pageSize) || (pageSize !== null && Number(pageSize) > MAX_PAGE_SIZE)) {
    return Response.json({ error: `page/pageSize 必须是正整数，pageSize 上限 ${MAX_PAGE_SIZE}`, code: 'invalid_page' }, { status: 400 });
  }
  try {
    return Response.json(await costCalls(id, {
      page: page ? Number(page) : 1,
      pageSize: pageSize ? Number(pageSize) : 50,
      stage: url.searchParams.get('stage') ?? undefined,
      taskId: url.searchParams.get('taskId') ?? undefined,
    }));
  } catch (error) {
    const mapped = costErrorResponse(error);
    if (mapped) return mapped;
    throw error;
  }
}
