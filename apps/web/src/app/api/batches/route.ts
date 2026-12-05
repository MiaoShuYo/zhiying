import { NextResponse } from 'next/server';
import { BatchError, batchView, createBatch, listBatches, runBatchTick, startBatchScheduler } from '@/lib/batch-queue';

export const runtime = 'nodejs';

/** #343 批量提交：N 个项目参数组 → 现有 render 队列；部分非法项逐条拒绝，合法项照常入批。 */
export async function POST(request: Request) {
  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return NextResponse.json({ error: '请求不是合法 JSON' }, { status: 400 });
  }
  try {
    const { batch, rejected } = await createBatch((payload ?? {}) as Record<string, unknown>);
    startBatchScheduler();
    await runBatchTick(); // 立即尝试释放，创建返回即可看到 queued/pending 实况
    const fresh = await import('@/lib/batch-queue').then(module => module.readBatch(batch.id));
    return NextResponse.json({ batch: batchView(fresh ?? batch), rejected }, { status: 201 });
  } catch (error) {
    if (error instanceof BatchError) {
      return NextResponse.json(
        { error: error.message, ...(error.code ? { code: error.code } : {}) },
        { status: error.status },
      );
    }
    return NextResponse.json({ error: error instanceof Error ? error.message : '批量提交失败' }, { status: 500 });
  }
}

export async function GET() {
  try {
    const batches = await listBatches();
    return NextResponse.json({ batches: batches.map(batchView) });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : '读取批次失败' }, { status: 500 });
  }
}
