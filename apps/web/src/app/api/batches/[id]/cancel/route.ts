import { NextResponse } from 'next/server';
import { BatchError, batchView, cancelBatch } from '@/lib/batch-queue';

export const runtime = 'nodejs';

/** #343 批次取消：只取消未开始的子任务（pending/queued），running 的继续跑完。 */
export async function POST(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  try {
    return NextResponse.json({ batch: batchView(await cancelBatch(id)) });
  } catch (error) {
    if (error instanceof BatchError) {
      return NextResponse.json({ error: error.message, ...(error.code ? { code: error.code } : {}) }, { status: error.status });
    }
    return NextResponse.json({ error: error instanceof Error ? error.message : '取消批次失败' }, { status: 500 });
  }
}
