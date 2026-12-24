import { getBenchDataset } from '@/lib/bench/service';
import { benchErrorJson } from '@/lib/bench/http';

export const runtime = 'nodejs';

/** GET：某版本数据集详情（本机单用户，可见样本与金标；金标不进入模型输入）。read 档。 */
export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    return Response.json(getBenchDataset(decodeURIComponent(id)));
  } catch (error) {
    return benchErrorJson(error);
  }
}
