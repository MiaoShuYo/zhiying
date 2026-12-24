import { resumeBenchRun } from '@/lib/bench/service';
import { benchErrorJson } from '@/lib/bench/http';
import { BenchError } from '@/lib/bench/errors';

export const runtime = 'nodejs';

/** POST：续跑中断/取消/部分完成的 run（同配置同数据集，跳过已完成样本不重复计样本）。execute 档。 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    let baseUrl: string | undefined;
    try {
      const text = await request.text();
      if (text.trim()) {
        const body = JSON.parse(text) as { baseUrl?: unknown };
        if (typeof body.baseUrl === 'string') baseUrl = body.baseUrl;
      }
    } catch {
      throw new BenchError(400, 'invalid_request', '请求体必须是合法 JSON');
    }
    const started = await resumeBenchRun(decodeURIComponent(id), baseUrl ? { baseUrl } : {});
    started.done.catch(() => { /* 失败已写 failed manifest */ });
    return Response.json({ runId: started.runId, status: 'running', statusUrl: started.statusUrl, resumedFrom: started.resumedFrom }, { status: 202 });
  } catch (error) {
    return benchErrorJson(error);
  }
}
