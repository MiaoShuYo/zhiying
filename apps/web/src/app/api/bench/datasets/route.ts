import { listBenchDatasets } from '@/lib/bench/service';
import { benchErrorJson } from '@/lib/bench/http';

export const runtime = 'nodejs';

/** GET：列出版本化脱敏数据集（版本/样本数/哈希/覆盖/变更记录）。read 档。 */
export async function GET() {
  try {
    return Response.json(listBenchDatasets());
  } catch (error) {
    return benchErrorJson(error);
  }
}
