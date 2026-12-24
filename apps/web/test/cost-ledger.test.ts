/**
 * #347 资源成本账本与预算准入自测（契约 §8 测试映射，QA v1.2 计划的复核底稿）。
 *
 * 覆盖：计价三态（actual/estimated/unknown 不折 0）、失败重试落行、临界值（≥ 拦截）、
 * confirm 10 分钟续行窗口（开窗/过期/重设失效）、并发精确 K 放行、重启持久化、脱敏、
 * 四条 API 错误码、以及「上游零调用」（mock 计数证明 402 拦截发生在 fetch 之前）。
 * 沙箱套路与其余 suite 相同：临时库 + migrate diff 建表，不碰仓库 data/m2v.db。
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

// 跨进程 slot 目录放临时目录，避免测试在仓库外创建 data/ollama-locks（同 llm-gateway 套路）。
process.env.OLLAMA_LOCK_DIR = mkdtempSync(join(tmpdir(), 'm2v-cost-ledger-'));

const repo = process.cwd();
const sandbox = resolve(repo, 'data', `test-cost-${randomUUID()}`);

let db: any;
let ledger: typeof import('../src/lib/cost-ledger');
let summaryRoute: typeof import('../src/app/api/projects/[id]/costs/summary/route');
let callsRoute: typeof import('../src/app/api/projects/[id]/costs/calls/route');
let budgetRoute: typeof import('../src/app/api/projects/[id]/budget/route');
let confirmRoute: typeof import('../src/app/api/projects/[id]/budget/confirm/route');
let ready: Promise<void> | null = null;

function setup(): Promise<void> {
  if (!ready) {
    ready = (async () => {
      mkdirSync(join(sandbox, 'apps/web'), { recursive: true });
      process.env.DATABASE_URL = `file:${join(sandbox, 'test.db').replaceAll('\\', '/')}`;
      const sql = execFileSync(process.execPath, [join(repo, 'apps/web/node_modules/prisma/build/index.js'), 'migrate', 'diff', '--from-empty', '--to-schema-datamodel', join(repo, 'apps/web/prisma/schema.prisma'), '--script'], { env: process.env, encoding: 'utf8' });
      const database = new DatabaseSync(join(sandbox, 'test.db'));
      database.exec(sql);
      database.close();
      process.chdir(join(sandbox, 'apps/web'));
      ({ db } = await import('../src/lib/db'));
      ledger = await import('../src/lib/cost-ledger');
      summaryRoute = await import('../src/app/api/projects/[id]/costs/summary/route');
      callsRoute = await import('../src/app/api/projects/[id]/costs/calls/route');
      budgetRoute = await import('../src/app/api/projects/[id]/budget/route');
      confirmRoute = await import('../src/app/api/projects/[id]/budget/confirm/route');
    })();
  }
  return ready;
}

after(async () => {
  try { await db?.$disconnect?.(); } catch { /* 沙箱即将整体删除 */ }
  process.chdir(repo);
  await rm(sandbox, { recursive: true, force: true });
});

const newProject = async (budget?: { limitUsd: number | null; strategy?: string; currency?: string }) =>
  db.project.create({
    data: {
      name: `成本-${randomUUID().slice(0, 8)}`,
      ...(budget
        ? { budgetLimitUsd: budget.limitUsd, budgetStrategy: budget.strategy ?? 'stop', budgetCurrency: budget.currency ?? 'USD' }
        : {}),
    },
  });

const params = (id: string) => ({ params: Promise.resolve({ id }) });
const json = async (response: Response) => await response.json() as any;
const admit = (projectId: string, extra: Partial<{ stage: string; taskId: string; attempt: number; provider: string; model: string }> = {}) =>
  ledger.assertBudgetAllows({ projectId, provider: extra.provider ?? 'mimo', model: extra.model ?? 'mimo-v2.5', stage: extra.stage ?? 'storyboarding', taskId: extra.taskId, attempt: extra.attempt });

// ── §8 已知/未知计价 ─────────────────────────────────────────────
test('#347-1 计价三态：actual 账单字段、单价表 estimated、本机 estimated=0、无条目 unknown 不折 0', async () => {
  await setup();

  const actual = ledger.priceCall({ provider: 'mimo', model: 'mimo-v2.5', tokenIn: 1000, tokenOut: 2000, upstreamCost: 0.42, upstreamCostField: 'total_cost' });
  assert.equal(actual.costBasis, 'actual');
  assert.equal(actual.costAmount, 0.42);
  assert.match(actual.costNote, /total_cost/);

  const estimated = ledger.priceCall({ provider: 'mimo', model: 'mimo-v2.5', tokenIn: 1000, tokenOut: 2000 });
  assert.equal(estimated.costBasis, 'estimated');
  assert.equal(estimated.costAmount, 0.0005, '单价表推算 (1000×0.1 + 2000×0.2)/1e6');
  assert.match(estimated.costNote, new RegExp(ledger.PRICE_TABLE_VERSION));

  // 裁决③：本机推理 → estimated=0 + 依据「本机推理，无账单」。
  const local = ledger.priceCall({ provider: 'f5', model: 'f5-local', tokenIn: 100, tokenOut: 100 });
  assert.equal(local.costBasis, 'estimated');
  assert.equal(local.costAmount, 0);
  assert.match(local.costNote, /本机推理，无账单/);

  const unknown = ledger.priceCall({ provider: 'some-online', model: 'gpt-x', tokenIn: 100, tokenOut: 100 });
  assert.equal(unknown.costBasis, 'unknown');
  assert.equal(unknown.costAmount, null, 'unknown 必须是 null，禁止 0 充当未知');

  // 契约变更清单①：单价表有条目但上游未返回 usage → 严格 unknown（不折 0）。
  const noUsage = ledger.priceCall({ provider: 'mimo', model: 'mimo-v2.5' });
  assert.equal(noUsage.costBasis, 'unknown');
  assert.equal(noUsage.costAmount, null);
  assert.match(noUsage.costNote, /usage/);
});

// ── §8 失败与重试 ────────────────────────────────────────────────
test('#347-2 失败与重试各自落行、attempt 递增、已知费用不丢、占位释放', async () => {
  await setup();
  const p = await newProject();

  const first = await admit(p.id, { stage: 'voice', taskId: 'job-1', attempt: 1 });
  await ledger.finalizeCall(first.callId, { outcome: 'failed', upstreamCost: 0.12, upstreamCostField: 'total_cost' });
  const second = await admit(p.id, { stage: 'voice', taskId: 'job-1', attempt: 2 });
  await ledger.finalizeCall(second.callId, { outcome: 'retried', upstreamCost: 0.34, upstreamCostField: 'total_cost' });

  const rows = await db.costCall.findMany({ where: { projectId: p.id }, orderBy: { attempt: 'asc' } });
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((row: any) => row.outcome), ['failed', 'retried']);
  assert.deepEqual(rows.map((row: any) => row.attempt), [1, 2]);
  assert.equal(rows[0].costAmount, 0.12, '失败行保留已知费用');
  assert.equal(rows[1].costAmount, 0.34, '重试行费用不丢');
  assert.ok(rows.every((row: any) => row.reserveAmount === null), '回填后占位释放，不与 costAmount 重复计入');

  const summary = await ledger.costSummary(p.id);
  assert.equal(summary.totals.failed, 1);
  assert.equal(summary.totals.retried, 1);
  assert.equal(summary.budget.spent.actual, 0.46);
  assert.equal(summary.budget.spent.unknownCalls, 0);
});

// ── §8 临界值 ────────────────────────────────────────────────────
test('#347-3 临界：spent 恰等 limit → 402 拦截；差 0.01 → 放行；超限事件审计落盘', async () => {
  await setup();

  const exact = await newProject({ limitUsd: 0.5, strategy: 'stop' });
  const seed = await admit(exact.id);
  await ledger.finalizeCall(seed.callId, { outcome: 'ok', upstreamCost: 0.5, upstreamCostField: 'total_cost' });

  await assert.rejects(() => admit(exact.id), (error: any) => {
    assert.ok(error instanceof ledger.BudgetExceededError, '必须是预算拦截错误');
    assert.equal(error.status, 402);
    assert.equal(error.code, 'budget_exceeded');
    assert.equal(error.spent, 0.5);
    assert.equal(error.limitUsd, 0.5);
    assert.equal(error.currency, 'USD');
    return true;
  });
  // 契约变更清单②：超限审计事件在事务回滚之外落盘，不随拒绝消失。
  const exceededEvents = await db.budgetEvent.findMany({ where: { projectId: exact.id, kind: 'exceeded' } });
  assert.equal(exceededEvents.length, 1, '402 拦截必须留下 exceeded 审计事件');
  const leakedPending = await db.costCall.count({ where: { projectId: exact.id, outcome: 'pending' } });
  assert.equal(leakedPending, 0, '被拒绝的调用不得留下 pending 占位');

  const nearMiss = await newProject({ limitUsd: 0.51, strategy: 'stop' });
  const admitted = await admit(nearMiss.id);
  assert.ok(admitted.callId, 'spent 比 limit 少 0.01 必须放行');
});

// ── §8 超限确认（10 分钟续行窗口，裁决①） ──────────────────────
test('#347-4 confirm 策略：409 → 开 10 分钟窗口 → 放行；过期与预算重设即失效；stop 无通道', async () => {
  await setup();

  const p = await newProject({ limitUsd: 0.1, strategy: 'confirm' });
  const seed = await admit(p.id, { stage: 'voice' });
  await ledger.finalizeCall(seed.callId, { outcome: 'ok', upstreamCost: 0.1, upstreamCostField: 'total_cost' });

  await assert.rejects(() => admit(p.id, { stage: 'voice' }), (error: any) => {
    assert.ok(error instanceof ledger.BudgetExceededError);
    assert.equal(error.status, 409);
    assert.equal(error.code, 'budget_confirmation_required');
    assert.match(String(error.hint), /budget\/confirm/);
    return true;
  });

  const grant = await ledger.confirmBudget(p.id, '自测确认');
  const remaining = Date.parse(grant.validUntil) - Date.now();
  assert.ok(remaining > 0, '窗口必须是未来时刻');
  assert.ok(remaining <= ledger.CONFIRM_WINDOW_MS, '窗口不得超过 10 分钟');

  const inWindow = await admit(p.id, { stage: 'voice' });
  assert.ok(inWindow.callId, '窗口内超限调用必须放行');
  await ledger.finalizeCall(inWindow.callId, { outcome: 'ok', upstreamCost: 0, upstreamCostField: 'total_cost' });

  // 窗口过期 → 重新拦截。
  await db.budgetEvent.updateMany({ where: { projectId: p.id, kind: 'confirm' }, data: { validUntil: new Date(Date.now() - 1000) } });
  await assert.rejects(() => admit(p.id, { stage: 'voice' }), (error: any) => error.status === 409);

  // 新开窗口后，预算被重设 → 授权立即失效（契约 §5）。
  await ledger.confirmBudget(p.id);
  await ledger.setBudget(p.id, { limitUsd: 0.05, strategy: 'confirm' });
  await assert.rejects(() => admit(p.id, { stage: 'voice' }), (error: any) => {
    assert.equal(error.status, 409, '重设预算后续行窗口必须失效');
    return true;
  });

  // stop 策略：402 且没有确认通道。
  const stopped = await newProject({ limitUsd: 0.1, strategy: 'stop' });
  const seedStop = await admit(stopped.id);
  await ledger.finalizeCall(seedStop.callId, { outcome: 'ok', upstreamCost: 0.1, upstreamCostField: 'total_cost' });
  await assert.rejects(() => admit(stopped.id), (error: any) => error.status === 402);
  await assert.rejects(() => ledger.confirmBudget(stopped.id), (error: any) => {
    assert.equal(error.status, 409);
    assert.equal(error.code, 'budget_strategy_stop');
    return true;
  });

  // 未设预算 → 400 budget_not_configured。
  const bare = await newProject();
  await assert.rejects(() => ledger.confirmBudget(bare.id), (error: any) => {
    assert.equal(error.status, 400);
    assert.equal(error.code, 'budget_not_configured');
    return true;
  });
});

// ── §8 并发竞争 ──────────────────────────────────────────────────
test('#347-5 并发准入：limit 0.002 下 5 并发 → 恰 2 笔放行、其余 402、无双放行', async () => {
  await setup();
  const p = await newProject({ limitUsd: 0.002, strategy: 'stop' });
  // mimo-v2.5 单次占位上限 = (2048×0.1 + 4096×0.2)/1e6 = 0.001024 → 第 2 笔在途后 spent ≥ limit。
  const results = await Promise.allSettled(
    Array.from({ length: 5 }, (_, index) => admit(p.id, { taskId: `job-${index}` })),
  );
  const admitted = results.filter(result => result.status === 'fulfilled');
  const rejected = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
  assert.equal(admitted.length, 2, `固定单价下应恰 2 笔放行，实际 ${admitted.length}`);
  assert.equal(rejected.length, 3);
  for (const result of rejected) {
    assert.ok(result.reason instanceof ledger.BudgetExceededError, `拒绝必须是预算错误，实际：${String(result.reason)}`);
    assert.equal(result.reason.status, 402);
  }
  const pendingRows = await db.costCall.count({ where: { projectId: p.id, outcome: 'pending' } });
  assert.equal(pendingRows, 2, '放行笔数必须与 pending 占位行一致（事务无双放行）');
});

// ── §8 重启持久化 ────────────────────────────────────────────────
test('#347-6 重启持久化：全新连接读回 summary/calls/budget 一致', async () => {
  await setup();
  const p = await newProject({ limitUsd: 5, strategy: 'confirm' });
  const row = await admit(p.id, { stage: 'voice', provider: 'f5', model: 'f5-local' });
  await ledger.finalizeCall(row.callId, { outcome: 'ok', tokenIn: 10, tokenOut: 20 });
  await ledger.confirmBudget(p.id, '持久化检查');
  const before = await ledger.costSummary(p.id);

  // 等价「重启后首次读取」：与模块内连接完全独立的新连接。
  const { PrismaClient } = await import('@prisma/client');
  const fresh = new PrismaClient();
  try {
    const project = await fresh.project.findUnique({ where: { id: p.id }, select: { budgetLimitUsd: true, budgetStrategy: true, budgetCurrency: true } });
    assert.equal(project?.budgetLimitUsd, 5);
    assert.equal(project?.budgetStrategy, 'confirm');
    assert.equal(project?.budgetCurrency, 'USD');
    assert.equal(await fresh.costCall.count({ where: { projectId: p.id, outcome: 'ok' } }), 1);
    assert.equal(await fresh.budgetEvent.count({ where: { projectId: p.id, kind: 'confirm' } }), 1);
  } finally {
    await fresh.$disconnect();
  }

  const after = await ledger.costSummary(p.id);
  assert.deepEqual(after.totals, before.totals);
  assert.equal(after.budget.spent.actual, before.budget.spent.actual);
  assert.ok(after.budget.confirmValidUntil, '续行窗口必须持久化（重启有效）');
  const localRow = after.byStage.find(stage => stage.stage === 'voice');
  assert.equal(localRow?.estimated, 0, '本机推理按裁决③ 记 estimated=0');
});

// ── §8 脱敏 ──────────────────────────────────────────────────────
test('#347-7 脱敏：summary/calls/budget 序列化无凭证形态', async () => {
  await setup();
  const p = await newProject({ limitUsd: 9, strategy: 'confirm' });
  const row = await admit(p.id, { stage: 'voice' });
  await ledger.finalizeCall(row.callId, { outcome: 'ok', tokenIn: 3, tokenOut: 4 });

  const payloads = [
    JSON.stringify(await ledger.costSummary(p.id)),
    JSON.stringify(await ledger.costCalls(p.id, {})),
    JSON.stringify(await ledger.readBudgetView(p.id)),
  ];
  for (const text of payloads) {
    assert.ok(!/(?:api[_-]?key|secret|password|authorization)["']?\s*[:=]\s*["']?[A-Za-z0-9_\-]{8,}/i.test(text), `不得出现凭证键值：${text.slice(0, 120)}`);
    assert.ok(!/\bsk-[A-Za-z0-9]{10,}/.test(text), '不得出现密钥形态字符串');
    assert.ok(!/\bBearer\s+[A-Za-z0-9._\-]{10,}/.test(text), '不得出现 Bearer 凭证');
  }
});

// ── §8 四条 API 与错误码 ────────────────────────────────────────
test('#347-8 四条 API：200 形状与 404/400/409 错误码按契约', async () => {
  await setup();
  const p = await newProject({ limitUsd: 1, strategy: 'confirm' });

  // GET summary
  const summaryResponse = await summaryRoute.GET(new Request('http://localhost/api/x'), params(p.id));
  assert.equal(summaryResponse.status, 200);
  const summary = await json(summaryResponse);
  assert.equal(summary.projectId, p.id);
  assert.equal(summary.currency, 'USD');
  assert.equal(summary.budget.limitUsd, 1);
  assert.equal(summary.budget.strategy, 'confirm');
  assert.equal(typeof summary.budget.spent.actual, 'number');
  assert.equal(typeof summary.budget.spent.unknownCalls, 'number');
  assert.ok(typeof summary.budget.spent.unknownNote === 'string' && summary.budget.spent.unknownNote.length > 0, 'unknownNote 必须在场（前端 tooltip 消费）');
  assert.ok(Array.isArray(summary.byStage));
  assert.deepEqual(Object.keys(summary.totals).sort(), ['calls', 'failed', 'ok', 'retried']);

  const missing = await summaryRoute.GET(new Request('http://localhost/api/x'), params('no-such-project'));
  assert.equal(missing.status, 404);
  assert.equal((await json(missing)).code, 'not_found');

  // GET calls（分页 + 非法页码）
  const callsResponse = await callsRoute.GET(new Request('http://localhost/api/x?page=1&pageSize=10'), params(p.id));
  assert.equal(callsResponse.status, 200);
  const calls = await json(callsResponse);
  assert.equal(calls.page, 1);
  assert.equal(calls.pageSize, 10);
  assert.equal(typeof calls.total, 'number');
  assert.ok(Array.isArray(calls.items));
  const invalidPage = await callsRoute.GET(new Request('http://localhost/api/x?page=0'), params(p.id));
  assert.equal(invalidPage.status, 400);
  assert.equal((await json(invalidPage)).code, 'invalid_page');
  // QA C07：pageSize 越界（>100）必须 400，不静默截断。
  const oversized = await callsRoute.GET(new Request('http://localhost/api/x?pageSize=201'), params(p.id));
  assert.equal(oversized.status, 400, 'pageSize=201 必须 400 invalid_page');
  assert.equal((await json(oversized)).code, 'invalid_page');
  const oversizedHuge = await callsRoute.GET(new Request('http://localhost/api/x?pageSize=1000'), params(p.id));
  assert.equal(oversizedHuge.status, 400, 'pageSize=1000 必须 400 invalid_page');
  const atLimit = await callsRoute.GET(new Request('http://localhost/api/x?pageSize=100'), params(p.id));
  assert.equal(atLimit.status, 200, 'pageSize=100 恰在上限必须放行');

  // PUT budget（成功 / 非法 / 404）
  const putResponse = await budgetRoute.PUT(new Request('http://localhost/api/x', { method: 'PUT', body: JSON.stringify({ limitUsd: 2.5, strategy: 'confirm' }) }), params(p.id));
  assert.equal(putResponse.status, 200);
  const put = await json(putResponse);
  assert.equal(put.ok, true);
  assert.equal(put.budget.limitUsd, 2.5);
  assert.equal(put.budget.strategy, 'confirm');
  const invalidBudget = await budgetRoute.PUT(new Request('http://localhost/api/x', { method: 'PUT', body: JSON.stringify({ limitUsd: -1 }) }), params(p.id));
  assert.equal(invalidBudget.status, 400);
  assert.equal((await json(invalidBudget)).code, 'invalid_budget');
  const missingBudget = await budgetRoute.PUT(new Request('http://localhost/api/x', { method: 'PUT', body: JSON.stringify({ limitUsd: 1 }) }), params('no-such-project'));
  assert.equal(missingBudget.status, 404);

  // POST confirm（400 未设预算 / 409 stop 策略 / 200 开窗）
  const bare = await newProject();
  const notConfigured = await confirmRoute.POST(new Request('http://localhost/api/x', { method: 'POST', body: '{}' }), params(bare.id));
  assert.equal(notConfigured.status, 400);
  assert.equal((await json(notConfigured)).code, 'budget_not_configured');
  const stopped = await newProject({ limitUsd: 1, strategy: 'stop' });
  const stopConfirm = await confirmRoute.POST(new Request('http://localhost/api/x', { method: 'POST', body: '{}' }), params(stopped.id));
  assert.equal(stopConfirm.status, 409);
  assert.equal((await json(stopConfirm)).code, 'budget_strategy_stop');
  const confirmed = await confirmRoute.POST(new Request('http://localhost/api/x', { method: 'POST', body: JSON.stringify({ note: '自测' }) }), params(p.id));
  assert.equal(confirmed.status, 200);
  const grant = await json(confirmed);
  assert.equal(grant.ok, true);
  assert.ok(grant.grant.validUntil);

  // PUT 重设预算 → 既有续行窗口立即失效（契约 §5）。
  await budgetRoute.PUT(new Request('http://localhost/api/x', { method: 'PUT', body: JSON.stringify({ limitUsd: 3, strategy: 'confirm' }) }), params(p.id));
  const view = await ledger.readBudgetView(p.id);
  assert.equal(view.confirmValidUntil, null, '重设预算必须作废未过期窗口');
});

// ── §8 上游零调用（mock 计数，Chief 点名的证据） ────────────────
test('#347-9 上游零调用：402 在 fetch 之前拦下（计数=0），放行路径本地 estimated=0 落账', async () => {
  await setup();
  const { createLlmGateway } = await import('../src/lib/llm/gateway');

  const model = 'qwen3:4b';
  const config = {
    providers: [{
      id: 'ollama-local',
      type: 'ollama' as const,
      baseUrl: 'http://127.0.0.1:11434',
      models: [{ model, capabilities: ['structured-output', 'streaming', 'usage'] as any }],
      defaultModel: model,
      keepAlive: '30m',
      numCtx: 4096,
      stream: true,
    }],
    defaultProviderId: 'ollama-local',
    defaultModel: model,
    warnings: [],
  };
  let fetchCount = 0;
  const fixtureFetch = (async () => {
    fetchCount += 1;
    return new Response(
      [{ message: { content: '场景' }, done: true, done_reason: 'stop' }].map(chunk => `${JSON.stringify(chunk)}\n`).join(''),
      { headers: { 'content-type': 'application/x-ndjson' } },
    );
  }) as typeof fetch;
  const gateway = createLlmGateway(config as any, { fetch: fixtureFetch });

  // 预算耗尽（stop）：拦截必须发生在任何上游请求之前。
  const blocked = await newProject({ limitUsd: 0.01, strategy: 'stop' });
  const seed = await admit(blocked.id);
  await ledger.finalizeCall(seed.callId, { outcome: 'ok', upstreamCost: 0.01, upstreamCostField: 'total_cost' });

  await assert.rejects(
    () => gateway.generate({ task: 'storyboard', model, messages: [{ role: 'user', content: '生成分镜' }], billing: { projectId: blocked.id, stage: 'storyboarding' } }),
    (error: any) => {
      assert.ok(error instanceof ledger.BudgetExceededError, '402 必须原样抛出（不包装）');
      assert.equal(error.status, 402);
      return true;
    },
  );
  assert.equal(fetchCount, 0, '上游零调用：402 拦截必须发生在 fetch 之前');
  assert.equal(await db.costCall.count({ where: { projectId: blocked.id, outcome: 'pending' } }), 0, '被拒调用不留占位');

  // 放行路径：本机 provider → estimated=0 落账（裁决③），fetch 恰好 1 次。
  const open = await newProject();
  const result = await gateway.generate({ task: 'storyboard', model, messages: [{ role: 'user', content: '生成分镜' }], billing: { projectId: open.id, stage: 'storyboarding', taskId: 'job-billing' } });
  assert.ok(result.text.length > 0);
  assert.equal(fetchCount, 1);

  const billed = await db.costCall.findFirst({ where: { projectId: open.id } });
  assert.ok(billed, '放行的调用必须落账');
  assert.equal(billed.outcome, 'ok');
  assert.equal(billed.stage, 'storyboarding');
  assert.equal(billed.taskId, 'job-billing');
  assert.equal(billed.provider, 'ollama-local');
  assert.equal(billed.costBasis, 'estimated');
  assert.equal(billed.costAmount, 0, '本机推理按裁决③ 记有据 0');
  assert.match(billed.costNote, /本机推理，无账单/);
  assert.equal(billed.reserveAmount, null, '回填后占位释放');
});
