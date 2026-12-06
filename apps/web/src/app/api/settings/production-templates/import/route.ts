import { NextResponse } from 'next/server';
import { ProductionTemplateError, importProductionTemplates } from '@/lib/production-templates';

export const runtime = 'nodejs';

/** #344 导入：envelope/数组/单对象均可；单条失败只跳过并给原因，重名自动加「副本」。 */
export async function POST(request: Request) {
  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return NextResponse.json({ error: '导入内容不是合法 JSON' }, { status: 400 });
  }
  try {
    return NextResponse.json(await importProductionTemplates(payload));
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : '导入模板失败' },
      { status: error instanceof ProductionTemplateError ? error.status : 500 },
    );
  }
}
