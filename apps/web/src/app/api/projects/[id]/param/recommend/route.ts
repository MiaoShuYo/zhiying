import { paramRecommend, paramErrorResponse } from '@/lib/param-service';

export const runtime = 'nodejs';

/** POST：可解释参数推荐（候选+被拒理由+降级+覆盖记录）。纯计算，不发起模型调用，#341。 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: '请求体必须是 JSON', code: 'invalid_request' }, { status: 400 });
  }
  try {
    return Response.json(await paramRecommend(id, body));
  } catch (error) {
    const mapped = paramErrorResponse(error);
    if (mapped) return mapped;
    throw error;
  }
}
