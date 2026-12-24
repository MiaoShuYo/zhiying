import { compareBenchRuns } from '@/lib/bench/service';
import { benchErrorJson, readJsonBody } from '@/lib/bench/http';

export const runtime = 'nodejs';

/** POST：生成对比报告（纯计算、不落盘、不调用模型）。readonly 档可调（#455：capability=read 覆盖 POST 默认）。 */
export async function POST(request: Request) {
  try {
    const body = await readJsonBody(request);
    const result = await compareBenchRuns(body);
    return Response.json({ comparison: result.comparison, markdown: result.markdown });
  } catch (error) {
    return benchErrorJson(error);
  }
}
