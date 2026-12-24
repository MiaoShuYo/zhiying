import { getBenchRunStatus } from '@/lib/bench/service';
import { benchErrorJson } from '@/lib/bench/http';

export const runtime = 'nodejs';

/** GET：单次运行状态/进度/报告/可续跑标记；磁盘 running 但本进程无任务 → interrupted。read 档。 */
export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    return Response.json(await getBenchRunStatus(decodeURIComponent(id)));
  } catch (error) {
    return benchErrorJson(error);
  }
}
