import { NextResponse } from 'next/server';
import { ProductionTemplateError, exportProductionTemplates } from '@/lib/production-templates';

export const runtime = 'nodejs';

/** #344 导出：envelope 可直接回灌 /import；敏感字段（apiKey/token/…）深度剔除。 */
export async function GET(request: Request) {
  try {
    const id = new URL(request.url).searchParams.get('id') ?? undefined;
    const envelope = await exportProductionTemplates(id);
    return NextResponse.json(envelope, {
      headers: {
        'content-disposition': `attachment; filename="m2v-templates-${envelope.exportedAt.slice(0, 10)}.json"`,
        'cache-control': 'no-store',
      },
    });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : '导出模板失败' },
      { status: error instanceof ProductionTemplateError ? error.status : 500 },
    );
  }
}
