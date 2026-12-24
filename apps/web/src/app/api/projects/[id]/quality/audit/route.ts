import { runProjectAudit, QualityRequestError } from '@/lib/quality-service';
import { NotFoundError } from '@/lib/cost-ledger';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** GET：统一质量审核（只读），phase=preflight|post-render，#345。 */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const phase = new URL(request.url).searchParams.get('phase');
  if (phase !== null && phase !== 'preflight' && phase !== 'post-render') {
    return Response.json({ error: 'phase 只能是 preflight 或 post-render', code: 'invalid_phase' }, { status: 400 });
  }
  try {
    return Response.json(await runProjectAudit(id, phase === 'post-render' ? 'post-render' : 'preflight'), {
      headers: { 'cache-control': 'no-store' },
    });
  } catch (error) {
    if (error instanceof NotFoundError) return Response.json({ error: error.message, code: error.code }, { status: 404 });
    if (error instanceof QualityRequestError) return Response.json({ error: error.message, code: error.code }, { status: error.status });
    throw error;
  }
}
