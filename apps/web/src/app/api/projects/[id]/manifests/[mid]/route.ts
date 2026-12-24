import { readManifest } from '@/lib/manifest-store';
import { manifestErrorResponse } from '@/lib/manifest-http';

export const runtime = 'nodejs';

/** GET：单条 manifest 全量（十项字段，缺失显式 unknown）。#373 */
export async function GET(_request: Request, { params }: { params: Promise<{ id: string; mid: string }> }) {
  const { id, mid } = await params;
  try {
    const manifest = await readManifest(mid);
    // 跨项目读取按不存在处理：不泄露其他项目的生成记录。
    if (!manifest || manifest.projectId !== id) {
      return Response.json({ error: `manifest 不存在：${mid}`, code: 'not_found' }, { status: 404 });
    }
    return Response.json(manifest);
  } catch (error) {
    return manifestErrorResponse(error, '读取生成记录失败');
  }
}
