import { runProjectFix, QualityRequestError } from '@/lib/quality-service';
import { NotFoundError } from '@/lib/cost-ledger';

export const runtime = 'nodejs';

/**
 * POST：授权后执行局部修复（#345）。
 * 页面操作者点击确认即授权；MCP 侧另有 confirm 门→delete 档（#455）。
 * body: { findingKeys: string[], maxRetries?: 1-5, phase?: 'preflight'|'post-render' }
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: '请求体必须是 JSON', code: 'invalid_fix_request' }, { status: 400 });
  }
  const record = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
  if (!record) return Response.json({ error: '请求体必须是 JSON 对象', code: 'invalid_fix_request' }, { status: 400 });

  const findingKeys = Array.isArray(record.findingKeys) ? record.findingKeys.filter((key): key is string => typeof key === 'string') : [];
  const phase = record.phase === 'post-render' ? 'post-render' as const : 'preflight' as const;
  let maxRetries: number | undefined;
  if (record.maxRetries !== undefined) {
    if (typeof record.maxRetries !== 'number' || !Number.isInteger(record.maxRetries) || record.maxRetries < 1 || record.maxRetries > 5) {
      return Response.json({ error: 'maxRetries 必须是 1-5 的整数', code: 'invalid_fix_request' }, { status: 400 });
    }
    maxRetries = record.maxRetries;
  }

  try {
    const result = await runProjectFix(id, findingKeys, { phase, ...(maxRetries !== undefined ? { maxRetries } : {}) });
    return Response.json({ results: result.results, report: result.report });
  } catch (error) {
    if (error instanceof NotFoundError) return Response.json({ error: error.message, code: error.code }, { status: 404 });
    if (error instanceof QualityRequestError) return Response.json({ error: error.message, code: error.code }, { status: error.status });
    throw error;
  }
}
