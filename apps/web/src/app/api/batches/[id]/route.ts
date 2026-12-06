import { NextResponse } from 'next/server';
import { batchView, readBatch, reconcileBatch, startBatchScheduler } from '@/lib/batch-queue';

export const runtime = 'nodejs';

/**
 * #343 批次详情：读取侧只对账不释放（job 表是唯一事实源，重启后靠它恢复）；
 * 同时拉起调度器——pending 子任务由定时器在 2.5s 内继续释放，队列自愈无需人工干预。
 */
export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const batch = await readBatch(id);
  if (!batch) return NextResponse.json({ error: '批次不存在', code: 'not_found' }, { status: 404 });
  try {
    startBatchScheduler();
    const fresh = batch.status === 'running' || batch.status === 'cancelling' ? await reconcileBatch(batch) : batch;
    return NextResponse.json({ batch: batchView(fresh) });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : '读取批次失败' }, { status: 500 });
  }
}
