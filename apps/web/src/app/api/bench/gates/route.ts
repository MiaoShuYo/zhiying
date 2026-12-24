import { getBenchGate, listBenchGates, saveBenchGate } from '@/lib/bench/service';
import { benchErrorJson, readJsonBody } from '@/lib/bench/http';

export const runtime = 'nodejs';

/** GET：列出版本化阈值表；?version=<v> 取指定版本（不存在 → 404 gate_not_found）。read 档。 */
export async function GET(request: Request) {
  try {
    const version = new URL(request.url).searchParams.get('version');
    if (version) return Response.json(await getBenchGate(version));
    return Response.json(await listBenchGates());
  } catch (error) {
    return benchErrorJson(error);
  }
}

/** PUT：保存版本化阈值表（未知键/越界/非法版本 → 400 invalid_gate；落盘 gates/<version>.json）。write 档。 */
export async function PUT(request: Request) {
  try {
    const body = await readJsonBody(request);
    const stored = await saveBenchGate(body);
    return Response.json(stored);
  } catch (error) {
    return benchErrorJson(error);
  }
}
