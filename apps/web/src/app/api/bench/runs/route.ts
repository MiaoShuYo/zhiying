import { listBenchRuns, startBenchRun } from '@/lib/bench/service';
import { benchErrorJson, readJsonBody } from '@/lib/bench/http';

export const runtime = 'nodejs';

/** GET：列出已落盘 run（状态/进度/门禁/人工复核状态）。read 档。 */
export async function GET() {
  try {
    return Response.json(await listBenchRuns());
  } catch (error) {
    return benchErrorJson(error);
  }
}

/** POST：创建并后台运行基准（仅本地 Ollama，会调用模型）。execute 档；先落 running manifest 再返回 202。 */
export async function POST(request: Request) {
  try {
    const body = await readJsonBody(request);
    const started = await startBenchRun(body);
    started.done.catch(() => { /* 失败已写 failed manifest，由状态/报告端点如实暴露 */ });
    return Response.json({ runId: started.runId, status: 'running', statusUrl: started.statusUrl }, { status: 202 });
  } catch (error) {
    return benchErrorJson(error);
  }
}
