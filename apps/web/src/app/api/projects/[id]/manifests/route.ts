import { listManifests } from '@/lib/manifest-store';
import { manifestErrorResponse } from '@/lib/manifest-http';

export const runtime = 'nodejs';

const isPositiveInt = (value: string | null) => value === null || /^[1-9]\d*$/.test(value);

/** GET：manifest 分页列表（projectId 过滤、createdAt 倒序、pageSize 上限 100）。#373 */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const url = new URL(request.url);
  const page = url.searchParams.get('page');
  const pageSize = url.searchParams.get('pageSize');
  if (!isPositiveInt(page) || !isPositiveInt(pageSize)) {
    return Response.json({ error: 'page/pageSize 必须是正整数', code: 'invalid_page' }, { status: 400 });
  }
  try {
    return Response.json(await listManifests({
      projectId: id,
      page: page ? Number(page) : 1,
      ...(pageSize ? { pageSize: Number(pageSize) } : {}),
    }));
  } catch (error) {
    return manifestErrorResponse(error, '读取生成记录列表失败');
  }
}
