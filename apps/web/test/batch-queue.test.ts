import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

// #343 批量视频生产：批次状态机、优先级/并发、失败隔离、只取消未开始、只重放失败、
// 结果汇总、steps 开关消费与重启恢复。沙箱套路与其余 suite 相同。
const repo = process.cwd();
const sandbox = resolve(repo, 'data', `test-batch-${randomUUID()}`);

let db: any;
let saveStoryboard: any;
let queue: typeof import('../src/lib/batch-queue');
let listRoute: typeof import('../src/app/api/batches/route');
let detailRoute: typeof import('../src/app/api/batches/[id]/route');
let cancelRoute: typeof import('../src/app/api/batches/[id]/cancel/route');
let retryRoute: typeof import('../src/app/api/batches/[id]/retry/route');
let saveProductionTemplate: any;
let ready: Promise<void> | null = null;

function setup(): Promise<void> {
  if (!ready) {
    ready = (async () => {
      await mkdir(join(sandbox, 'apps/web/public/audio'), { recursive: true });
      await mkdir(join(sandbox, 'apps/web/public/projects'), { recursive: true });
      process.env.DATABASE_URL = `file:${join(sandbox, 'test.db').replaceAll('\\', '/')}`;
      const sql = execFileSync(process.execPath, [join(repo, 'apps/web/node_modules/prisma/build/index.js'), 'migrate', 'diff', '--from-empty', '--to-schema-datamodel', join(repo, 'apps/web/prisma/schema.prisma'), '--script'], { env: process.env, encoding: 'utf8' });
      const database = new DatabaseSync(join(sandbox, 'test.db'));
      database.exec(sql);
      database.close();
      process.chdir(join(sandbox, 'apps/web'));
      ({ db } = await import('../src/lib/db'));
      ({ saveStoryboard } = await import('../src/lib/pipeline'));
      queue = await import('../src/lib/batch-queue');
      listRoute = await import('../src/app/api/batches/route');
      detailRoute = await import('../src/app/api/batches/[id]/route');
      cancelRoute = await import('../src/app/api/batches/[id]/cancel/route');
      retryRoute = await import('../src/app/api/batches/[id]/retry/route');
      ({ saveProductionTemplate } = await import('../src/lib/production-templates'));
    })();
  }
  return ready;
}

const post = (data: unknown) => new Request('http://localhost/api/batches', { method: 'POST', body: JSON.stringify(data) });
const params = (id: string) => ({ params: Promise.resolve({ id }) });
const body = async <T = Record<string, any>>(response: Response) => (await response.json()) as T;
/** 路由会拉起 2.5s 定时器（unref），测试里手动控制 tick，用完即停避免串扰。 */
const stopTimer = () => queue.stopBatchScheduler();

const boardOf = (title: string) => ({
  title,
  styleId: 'minimal-tech',
  aspectRatio: '16:9',
  scenes: [{ id: randomUUID(), type: 'title', title: '开场', narration: '第一句旁白。', duration: 4 }],
});

async function project(name: string): Promise<string> {
  const id = (await db.project.create({ data: { name, sourceText: '正文。'.repeat(10), status: 'awaiting_review' } })).id;
  await saveStoryboard(id, boardOf(name));
  return id;
}

const releaseFlags = { allowIssues: true, confirmRisks: true };

after(async () => {
  queue.stopBatchScheduler();
  if (db) await db.$disconnect();
  process.chdir(repo);
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try { await rm(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); break; } catch { await new Promise(done => setTimeout(done, 300)); }
  }
});

test('提交与释放：合法项入批、非法项逐条拒绝、job 打批次标记、并发内只放行一个', async () => {
  await setup();
  const good = await project('批量-好项目');
  const ghost = randomUUID();
  const response = await listRoute.POST(post({
    name: '首批',
    concurrency: 1,
    ...releaseFlags,
    items: [{ projectId: good }, { projectId: ghost }, { projectId: '' }, { projectId: good }],
  }));
  assert.equal(response.status, 201, await response.clone().text());
  const payload = await body<any>(response);
  assert.equal(payload.batch.items.length, 1, '只有合法项入批');
  assert.equal(payload.rejected.length, 3, '幽灵项目/缺 id/批内重复逐条拒绝');
  assert.match(payload.rejected[0].reason, /项目不存在/);
  assert.match(payload.rejected[2].reason, /重复提交/);
  assert.equal(payload.batch.status, 'running');
  assert.equal(payload.batch.summary.queued, 1, '创建即释放一项（全局默认单并发）');
  assert.equal(payload.batch.summary.pending, 0, '其余三项全被拒绝，无待释放项');

  const item = payload.batch.items[0];
  assert.ok(item.jobId, '释放后有 jobId');
  const job = await db.job.findUnique({ where: { id: item.jobId } });
  assert.equal(job.kind, 'render');
  const marked = JSON.parse(job.inputJson);
  assert.equal(marked.batchId, payload.batch.id, 'job.inputJson 带批次标记（可追踪）');
  assert.equal(marked.batchItemId, item.id);

  const allRejected = await listRoute.POST(post({ items: [{ projectId: randomUUID() }] }));
  assert.equal(allRejected.status, 400, '全部拒绝时不落批次');
  assert.equal((await listRoute.POST(post({ items: [] }))).status, 400, '空 items 拒绝');
  // 清场：释放出的 queued 任务会占死全局单并发槽，用完即取消，后续用例从干净槽位起步。
  await queue.cancelBatch(payload.batch.id);
  await queue.runBatchTick();
  stopTimer();
});

test('优先级：高优先批次先占全局单并发槽，低优先等下一轮', async () => {
  await setup();
  const lowProject = await project('优先级-低');
  const highProject = await project('优先级-高');
  const low = await queue.createBatch({ items: [{ projectId: lowProject }], priority: 0, ...releaseFlags });
  const high = await queue.createBatch({ items: [{ projectId: highProject }], priority: 10, ...releaseFlags });
  await queue.runBatchTick();
  const lowFresh = (await queue.readBatch(low.batch.id))!;
  const highFresh = (await queue.readBatch(high.batch.id))!;
  assert.equal(highFresh.items[0].status, 'queued', '高优先先释放');
  assert.equal(lowFresh.items[0].status, 'pending', '低优先在全局单并发下等待');
  // 高优先完成后，低优先才拿到槽。
  await db.job.update({ where: { id: highFresh.items[0].jobId }, data: { status: 'completed', outputPath: 'data/projects/x/output/y.mp4' } });
  await queue.runBatchTick();
  const lowAfter = (await queue.readBatch(low.batch.id))!;
  assert.equal(lowAfter.items[0].status, 'queued', '槽释放后低优先补位');
  await queue.cancelBatch(low.batch.id);
  stopTimer();
});

test('并发上限：BATCH_QUEUE_LIMIT 配置放开后按批次 concurrency 放行，超出留 pending', async () => {
  await setup();
  const projects = [await project('并发-甲'), await project('并发-乙'), await project('并发-丙')];
  process.env.BATCH_QUEUE_LIMIT = '2';
  try {
    const { batch } = await queue.createBatch({ items: projects.map(projectId => ({ projectId })), concurrency: 2, ...releaseFlags });
    await queue.runBatchTick();
    const fresh = (await queue.readBatch(batch.id))!;
    assert.equal(queue.summarize(fresh).queued, 2, '并发上限 2 内放行');
    assert.equal(queue.summarize(fresh).pending, 1, '第三项等待槽位');
    // 第二批并发 2 但全局已占满 → 一项都放不出来。
    const others = [await project('并发-丁'), await project('并发-戊')];
    const second = await queue.createBatch({ items: others.map(projectId => ({ projectId })), concurrency: 2, ...releaseFlags });
    await queue.runBatchTick();
    const secondFresh = (await queue.readBatch(second.batch.id))!;
    assert.equal(queue.summarize(secondFresh).queued, 0, '全局上限 2 已占满，后续批次等待');
    assert.equal(queue.summarize(secondFresh).pending, 2);
    await queue.cancelBatch(batch.id);
    await queue.cancelBatch(second.batch.id);
    await queue.runBatchTick();
  } finally {
    delete process.env.BATCH_QUEUE_LIMIT;
  }
  stopTimer();
});

test('失败隔离与结果汇总：单任务失败不阻断其余，完成态汇总路径与原因', async () => {
  await setup();
  const projects = [await project('隔离-失败项'), await project('隔离-成功一'), await project('隔离-成功二')];
  const { batch } = await queue.createBatch({ items: projects.map(projectId => ({ projectId })), concurrency: 1, ...releaseFlags });
  await queue.runBatchTick();
  let fresh = (await queue.readBatch(batch.id))!;
  assert.equal(fresh.items[0].status, 'queued');

  // 第一项渲染失败（失败隔离的核心：后续照常放行）。
  await db.job.update({ where: { id: fresh.items[0].jobId }, data: { status: 'failed', error: '渲染炸了' } });
  await queue.runBatchTick();
  fresh = (await queue.readBatch(batch.id))!;
  assert.equal(fresh.items[0].status, 'failed');
  assert.equal(fresh.items[0].error, '渲染炸了', '失败原因原样进汇总');
  assert.equal(fresh.items[1].status, 'queued', '失败不阻断下一项');
  assert.equal(fresh.status, 'running');

  await db.job.update({ where: { id: fresh.items[1].jobId }, data: { status: 'completed', outputPath: `data/projects/${projects[1]}/output/${fresh.items[1].jobId}.mp4` } });
  await queue.runBatchTick();
  fresh = (await queue.readBatch(batch.id))!;
  assert.equal(fresh.items[2].status, 'queued');
  await db.job.update({ where: { id: fresh.items[2].jobId }, data: { status: 'completed', outputPath: `data/projects/${projects[2]}/output/${fresh.items[2].jobId}.mp4` } });
  await queue.runBatchTick();
  fresh = (await queue.readBatch(batch.id))!;
  assert.equal(fresh.status, 'completed', '全部终态后批次完成');
  assert.deepEqual(queue.summarize(fresh), { total: 3, pending: 0, queued: 0, running: 0, succeeded: 2, failed: 1, cancelled: 0 });
  assert.equal(fresh.items[1].outputPath, `data/projects/${projects[1]}/output/${fresh.items[1].jobId}.mp4`, '成品路径进汇总');
  assert.match(String(fresh.items[2].outputPath), /output\/.+\.mp4$/);
  stopTimer();
});

test('真实预检失败（未配音项目 + 不带 allowIssues）成为明确失败原因', async () => {
  await setup();
  const bare = await project('预检-缺配音');
  const { batch } = await queue.createBatch({ items: [{ projectId: bare }], allowIssues: false, confirmRisks: false });
  await queue.runBatchTick();
  const fresh = (await queue.readBatch(batch.id))!;
  assert.equal(fresh.items[0].status, 'failed', '预检阻断 → 子任务失败');
  assert.match(String(fresh.items[0].error), /导出前检查|渲染前评估|错误/, `失败原因可读，实际：${fresh.items[0].error}`);
  await queue.runBatchTick();
  assert.equal((await queue.readBatch(batch.id))!.status, 'completed');
  stopTimer();
});

test('批次取消：只取消未开始（pending/queued），running 的任务不碰', async () => {
  await setup();
  const projects = [await project('取消-排队项'), await project('取消-待立项'), await project('取消-在跑项')];
  // 第一批：1 queued + 1 pending。
  const first = await queue.createBatch({ items: projects.slice(0, 2).map(projectId => ({ projectId })), concurrency: 1, ...releaseFlags });
  await queue.runBatchTick();
  let fresh = (await queue.readBatch(first.batch.id))!;
  assert.equal(fresh.items[0].status, 'queued');
  const cancelled = await cancelRoute.POST(new Request('http://localhost', { method: 'POST' }), params(first.batch.id));
  assert.equal(cancelled.status, 200);
  const cancelledBatch = (await body<any>(cancelled)).batch;
  assert.equal(cancelledBatch.items[0].status, 'cancelled');
  assert.equal(cancelledBatch.items[1].status, 'cancelled', 'pending 直接取消');
  assert.equal(cancelledBatch.status, 'cancelled');
  const job = await db.job.findUnique({ where: { id: fresh.items[0].jobId } });
  assert.equal(job.status, 'cancelled', 'queued 任务落 cancelled');
  stopTimer();

  // 第二批：任务在跑 → 取消批次只进入 cancelling，running 不动。
  const second = await queue.createBatch({ items: [{ projectId: projects[2] }], concurrency: 1, ...releaseFlags });
  await queue.runBatchTick();
  fresh = (await queue.readBatch(second.batch.id))!;
  await db.job.update({ where: { id: fresh.items[0].jobId }, data: { status: 'running' } });
  await queue.reconcileBatch((await queue.readBatch(second.batch.id))!); // item 同步为在途后再取消
  const runningCancel = await cancelRoute.POST(new Request('http://localhost', { method: 'POST' }), params(second.batch.id));
  assert.equal(runningCancel.status, 200);
  const runningBatch = (await body<any>(runningCancel)).batch;
  assert.equal(runningBatch.status, 'cancelling', '还有在途任务，批次进入 cancelling');
  assert.equal(runningBatch.items[0].status, 'running', 'running 子任务不被取消');
  const runningJob = await db.job.findUnique({ where: { id: fresh.items[0].jobId } });
  assert.equal(runningJob.status, 'running', '任务本体毫发无损');
  // 在途任务跑完 → 批次落定 cancelled（记录保留其结果）。
  await db.job.update({ where: { id: fresh.items[0].jobId }, data: { status: 'completed', outputPath: 'data/projects/z/output/z.mp4' } });
  await queue.runBatchTick();
  const settled = (await queue.readBatch(second.batch.id))!;
  assert.equal(settled.status, 'cancelled');
  assert.equal(settled.items[0].status, 'succeeded', '跑完的任务按事实记录');
  stopTimer();
});

test('批量重试：只重放失败子任务（成功项不动），无失败 409', async () => {
  await setup();
  const projects = [await project('重试-成功项'), await project('重试-失败项')];
  process.env.BATCH_QUEUE_LIMIT = '2';
  let batchId: string;
  try {
    const { batch } = await queue.createBatch({ items: projects.map(projectId => ({ projectId })), concurrency: 2, ...releaseFlags });
    batchId = batch.id;
    await queue.runBatchTick();
    let fresh = (await queue.readBatch(batchId))!;
    assert.equal(queue.summarize(fresh).queued, 2);
    // 一项成功、一项瞬态失败。
    await db.job.update({ where: { id: fresh.items[0].jobId }, data: { status: 'completed', outputPath: `data/projects/${projects[0]}/output/${fresh.items[0].jobId}.mp4` } });
    await db.job.update({ where: { id: fresh.items[1].jobId }, data: { status: 'failed', error: '节点抖动' } });
    await queue.runBatchTick();
    fresh = (await queue.readBatch(batchId))!;
    assert.equal(fresh.status, 'completed');
    assert.deepEqual(queue.summarize(fresh), { total: 2, pending: 0, queued: 0, running: 0, succeeded: 1, failed: 1, cancelled: 0 });

    const retried = await retryRoute.POST(new Request('http://localhost', { method: 'POST' }), params(batchId));
    assert.equal(retried.status, 200);
    const afterRetry = (await body<any>(retried)).batch;
    assert.equal(afterRetry.status, 'running');
    const succeededItem = afterRetry.items.find((item: any) => item.projectId === projects[0]);
    const failedItem = afterRetry.items.find((item: any) => item.projectId === projects[1]);
    assert.equal(succeededItem.status, 'succeeded', '成功项不被重放');
    assert.equal(failedItem.status, 'queued', '只有失败项被重放并已重新入队');
    assert.ok(failedItem.jobId, '重放生成新任务');
    assert.notEqual(failedItem.jobId, fresh.items[1].jobId, '是新 job，不是旧记录复活');
    await queue.cancelBatch(batchId);
    await queue.runBatchTick();
  } finally {
    delete process.env.BATCH_QUEUE_LIMIT;
  }

  // 无失败项的批次重试 → 409。
  const okProject = await project('重试-无需重试');
  const fine = await queue.createBatch({ items: [{ projectId: okProject }], ...releaseFlags });
  await queue.runBatchTick();
  const fineItem = (await queue.readBatch(fine.batch.id))!.items[0];
  await db.job.update({ where: { id: fineItem.jobId }, data: { status: 'completed', outputPath: 'data/projects/f/o.mp4' } });
  await queue.runBatchTick();
  const noFailed = await retryRoute.POST(new Request('http://localhost', { method: 'POST' }), params(fine.batch.id));
  assert.equal(noFailed.status, 409);
  assert.match((await body<any>(noFailed)).error, /没有失败/);
  stopTimer();
});

test('steps 开关与模板参数：steps.render 关闭整单拒绝，renderPreset 继承', async () => {
  await setup();
  const target = await project('模板-开关');
  const off = await saveProductionTemplate({
    name: `关渲染-${randomUUID().slice(0, 8)}`,
    aspectRatio: '16:9',
    subtitles: { preset: 'boxed', position: 'bottom', fontSize: 30 },
    transition: 'fade',
    steps: { source: true, storyboard: true, voice: true, render: false, export: true },
  });
  const blocked = await listRoute.POST(post({ templateId: off.id, items: [{ projectId: target }] }));
  assert.equal(blocked.status, 400);
  const blockedBody = await body<any>(blocked);
  assert.equal(blockedBody.code, 'step_disabled', 'steps.render 关闭 → 拒绝并给稳定 code');
  assert.match(blockedBody.error, /关闭了渲染步骤/);

  const draft = await saveProductionTemplate({
    name: `草稿默认-${randomUUID().slice(0, 8)}`,
    aspectRatio: '16:9',
    subtitles: { preset: 'boxed', position: 'bottom', fontSize: 30 },
    transition: 'fade',
    renderPreset: 'draft',
  });
  const inherited = await listRoute.POST(post({ templateId: draft.id, items: [{ projectId: target }], ...releaseFlags }));
  assert.equal(inherited.status, 201);
  const inheritedBody = await body<any>(inherited);
  assert.equal(inheritedBody.batch.items[0].preset, 'draft', '未指定 preset 时继承模板 renderPreset');
  assert.equal(inheritedBody.batch.templateId, draft.id, '批次记录来源模板（可追踪）');

  const missing = await listRoute.POST(post({ templateId: 'nope', items: [{ projectId: target }] }));
  assert.equal(missing.status, 404, '模板不存在 404');
  // 清场：继承批次已释放一个 queued 任务，占全局槽，用完即取消。
  await queue.cancelBatch(inheritedBody.batch.id);
  await queue.runBatchTick();
  stopTimer();
});

test('重启恢复：详情读取侧对账回填 job 终态，调度器把 pending 继续放出去', async () => {
  await setup();
  const projects = [await project('恢复-已完成'), await project('恢复-待立项')];
  const { batch } = await queue.createBatch({ items: projects.map(projectId => ({ projectId })), concurrency: 1, ...releaseFlags });
  await queue.runBatchTick();
  const before = (await queue.readBatch(batch.id))!;
  assert.equal(before.items[0].status, 'queued');
  // 模拟「服务器重启」：进程内调度器没了，job 已在别处完成。
  queue.stopBatchScheduler();
  await db.job.update({ where: { id: before.items[0].jobId }, data: { status: 'completed', outputPath: `data/projects/${projects[0]}/output/${before.items[0].jobId}.mp4` } });

  const detail = await detailRoute.GET(new Request(`http://localhost/api/batches/${batch.id}`), params(batch.id));
  assert.equal(detail.status, 200);
  const recovered = (await body<any>(detail)).batch;
  assert.equal(recovered.items[0].status, 'succeeded', '读取侧对账把 job 终态回填到子任务');
  assert.match(recovered.items[0].outputPath, /output\/.+\.mp4$/);
  assert.equal(recovered.status, 'running', '还有 pending，批次继续');

  await queue.runBatchTick();
  const resumed = (await queue.readBatch(batch.id))!;
  assert.equal(resumed.items[1].status, 'queued', '队列恢复：pending 被继续释放');

  const missing = await detailRoute.GET(new Request('http://localhost/api/batches/x'), params('x'));
  assert.equal(missing.status, 404);
  const listed = await listRoute.GET();
  assert.equal(listed.status, 200);
  assert.ok(((await body<any>(listed)).batches as any[]).some(item => item.id === batch.id), '列表可见');
  stopTimer();
});
