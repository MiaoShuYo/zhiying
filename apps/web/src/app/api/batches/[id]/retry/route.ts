import { NextResponse } from 'next/server';
import { BatchError, batchView, readBatch, retryBatch, runBatchTick } from '@/lib/batch-queue';

export const runtime = 'nodejs';

/** #343 批量重试：只把失败子任务放回队列，成功/取消的原样保留。 */
export async function POST(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  try {
    const batch = await retryBatch(id);
    await runBatchTick(); // 重试后立即尝试释放
    const fresh = await readBatch(id);
    return NextResponse.json({ batch: batchView(fresh ?? batch) });
  } catch (error) {
    if (error instanceof BatchError) {
      return NextResponse.json({ error: error.message, ...(error.code ? { code: error.code } : {}) }, { status: error.status });
    }
    return NextResponse.json({ error: error instanceof Error ? error.message : '重试批次失败' }, { status: 500 });
  }
}
