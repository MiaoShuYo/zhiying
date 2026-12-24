import { getBenchReport } from '@/lib/bench/service';
import { benchErrorJson } from '@/lib/bench/http';

export const runtime = 'nodejs';

/** GET：机器可读（format=json，默认）或人读（format=md）报告；同一 report.json 口径。read 档。 */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const format = new URL(request.url).searchParams.get('format') ?? 'json';
    const result = await getBenchReport(decodeURIComponent(id), format);
    if (result.format === 'md') {
      return new Response(result.markdown, {
        status: 200,
        headers: {
          'content-type': 'text/markdown; charset=utf-8',
          'content-disposition': `inline; filename="${result.runId}-report.md"`,
          'x-bench-gate-verdict': result.report.gate.verdict,
        },
      });
    }
    return Response.json(result.report);
  } catch (error) {
    return benchErrorJson(error);
  }
}
