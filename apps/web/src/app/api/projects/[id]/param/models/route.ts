import { paramModels, paramErrorResponse } from '@/lib/param-service';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** GET：模型/参数元数据（能力、上下文长度、单价三态、预算快照），#341 只读。 */
export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  try {
    return Response.json(await paramModels(id), { headers: { 'cache-control': 'no-store' } });
  } catch (error) {
    const mapped = paramErrorResponse(error);
    if (mapped) return mapped;
    throw error;
  }
}
