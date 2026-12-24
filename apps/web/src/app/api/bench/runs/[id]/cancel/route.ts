import { cancelBenchRun } from '@/lib/bench/service';
import { benchErrorJson } from '@/lib/bench/http';

export const runtime = 'nodejs';

/** POST：取消正在执行的运行（停止后续样本、保留已完成结果、标 cancelled 不参与通过）。execute 档。 */
export async function POST(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    return Response.json(await cancelBenchRun(decodeURIComponent(id)));
  } catch (error) {
    return benchErrorJson(error);
  }
}
