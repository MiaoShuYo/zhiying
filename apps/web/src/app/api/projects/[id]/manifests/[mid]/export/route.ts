import { exportManifest, readManifest } from '@/lib/manifest-store';
import { manifestErrorResponse } from '@/lib/manifest-http';

export const runtime = 'nodejs';

/**
 * GET：导出单条 manifest 为 JSON 信封（format/formatVersion/exportedAt/manifest）。
 * 导出层双层脱敏：按键名深度剔除密钥类字段 + 字符串 300 字截断（不外带完整敏感提示词）。#373
 */
export async function GET(_request: Request, { params }: { params: Promise<{ id: string; mid: string }> }) {
  const { id, mid } = await params;
  try {
    const stored = await readManifest(mid);
    if (!stored || stored.projectId !== id) {
      return Response.json({ error: `manifest 不存在：${mid}`, code: 'not_found' }, { status: 404 });
    }
    const envelope = await exportManifest(mid);
    return Response.json(envelope, {
      headers: {
        'content-disposition': `attachment; filename="m2v-manifest-${mid}-${envelope.exportedAt.slice(0, 10)}.json"`,
        'cache-control': 'no-store',
      },
    });
  } catch (error) {
    return manifestErrorResponse(error, '导出生成记录失败');
  }
}
