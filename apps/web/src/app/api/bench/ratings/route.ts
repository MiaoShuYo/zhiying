import { listBenchRatings, recordBenchRating } from '@/lib/bench/service';
import { benchErrorJson, readJsonBody } from '@/lib/bench/http';
import { BenchError } from '@/lib/bench/errors';

export const runtime = 'nodejs';

/** GET：列出某 run 的评分记录（?runId=）。read 档。 */
export async function GET(request: Request) {
  try {
    const runId = new URL(request.url).searchParams.get('runId');
    if (!runId) throw new BenchError(400, 'invalid_request', 'runId 查询参数必填');
    return Response.json(await listBenchRatings(runId));
  } catch (error) {
    return benchErrorJson(error);
  }
}

/** POST：录入人工/模型评分（校验+去重+持久化+重算报告与门禁）。write 档。 */
export async function POST(request: Request) {
  try {
    const body = await readJsonBody(request);
    const result = await recordBenchRating(body);
    return Response.json({
      ok: true,
      rating: result.rating,
      review: result.report.review ?? null,
      modelEval: result.report.modelEval ?? null,
      gate: result.report.gate,
      evaluators: result.report.evaluators,
    }, { status: 201 });
  } catch (error) {
    return benchErrorJson(error);
  }
}
