import { paramValidate, paramErrorResponse } from '@/lib/param-service';

export const runtime = 'nodejs';

/** POST：执行前校验（模型可用性/参数合法性/预算）。纯计算，不发起模型调用，#341。 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: '请求体必须是 JSON', code: 'invalid_request' }, { status: 400 });
  }
  try {
    return Response.json(await paramValidate(id, body));
  } catch (error) {
    const mapped = paramErrorResponse(error);
    if (mapped) return mapped;
    throw error;
  }
}
