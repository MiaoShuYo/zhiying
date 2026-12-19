/**
 * #337-4 安全：破坏性工具的 confirm 机制与影响面预览。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { requiresConfirm, confirmationRequired } from '../src/confirm.js';
import { callTool } from '../src/server.js';
import { createTokenGuard } from '../src/auth.js';
import { context, json, paths, recordingFetch, registryWithToken } from './helpers.js';

const GUARD = createTokenGuard('test-token');
const TOKEN = 'test-token';
/** Destructive tools need the destructive tier (#455); the legacy readwrite default refuses them. */
const DESTRUCTIVE = registryWithToken(TOKEN, { tier: 'destructive' });

async function call(name: string, args: Record<string, unknown>, respond?: Parameters<typeof recordingFetch>[0], ctx?: ReturnType<typeof context>) {
  const recorder = recordingFetch(respond ?? (() => json({ ok: true, deleted: true })));
  const result = await callTool(ctx ?? context(recorder, TOKEN, 5_000, undefined, DESTRUCTIVE), GUARD, TOKEN, name, args);
  return { result, recorder };
}

/** Seed a token through trusted test setup, not through MCP. */
async function confirmThen(name: string, args: Record<string, unknown>, respond?: Parameters<typeof recordingFetch>[0]) {
  const recorder = recordingFetch(respond);
  const ctx = context(recorder, TOKEN, 5_000, undefined, DESTRUCTIVE);
  const token = ctx.confirmation.issue(name, args).token;
  const result = await callTool(ctx, GUARD, TOKEN, name, { ...args, confirm: token });
  return { token, result, recorder };
}

test('confirm: true 不再放行——只认服务端签发的令牌（#368）', async () => {
  const { result, recorder } = await call('zhiying_project_delete', { id: 'p1', confirm: true }, () => json({ name: '演示项目', storyboard: { scenes: [] } }));
  assert.equal(result.ok, false, '裸 true 必须被拒绝，否则注入文本可自行授权');
  assert.ok(!result.ok && result.error.code === 'confirmationRequired');
  const details = result.error.details as { confirmationToken?: string; reason?: string };
  assert.equal(details.confirmationToken, undefined);
  assert.match(result.error.message, /知影页面/);
  assert.ok(!recorder.calls.some(call_ => call_.method === 'DELETE'), '不得执行删除');
});

test('MiMo settings changes and credential tests require the operator UI', async () => {
  for (const name of ['zhiying_mimo_settings_update', 'zhiying_mimo_connection_test']) {
    const { result, recorder } = await call(name, {});
    assert.ok(!result.ok && result.error.code === 'confirmationRequired');
    assert.equal(recorder.calls.length, 0);
  }
});

test('confirmationRequired 返回影响面预览，且结构符合契约', () => {
  const result = confirmationRequired('zhiying_project_delete', {
    summary: '将永久删除项目「测试」',
    affected: ['项目 测试', '场景 3 个'],
  });
  assert.equal(result.ok, false);
  assert.ok(!result.ok);
  assert.equal(result.error.code, 'confirmationRequired');
  assert.match(result.error.message, /敏感操作/);
  assert.match(result.error.message, /将永久删除项目「测试」/, '消息里要带影响面摘要');
  const details = result.error.details as { tool: string; requiredArgument: string; impact: { summary: string; affected: string[] } };
  assert.equal(details.tool, 'zhiying_project_delete');
  assert.equal(details.requiredArgument, 'confirm');
  assert.deepEqual(details.impact.affected, ['项目 测试', '场景 3 个']);
});
test('破坏性工具未带 confirm 时只返回预览，绝不发出删除请求', async () => {
  const { result, recorder } = await call('zhiying_project_delete', { id: 'p1' }, () => json({ name: '演示项目', storyboard: { scenes: [{}, {}, {}] } }));
  assert.equal(result.ok, false);
  assert.ok(!result.ok && result.error.code === 'confirmationRequired');
  assert.ok(!result.ok && /演示项目/.test(result.error.message), '预览应读出真实项目名');
  const impact = (result.error.details as { impact?: { affected?: string[] } } | undefined)?.impact;
  assert.ok(impact?.affected?.includes('场景 3 个'), '预览应包含场景数');

  const methods = recorder.calls.map(call_ => call_.method);
  assert.ok(!methods.includes('DELETE'), `不得执行删除，实际调用：${methods.join(',')}`);
  assert.deepEqual(paths(recorder), ['/api/projects/p1'], '只允许为了生成预览而读取项目');
});

test('破坏性工具两步确认后才执行，且令牌只对原参数有效', async () => {
  const { token, result, recorder } = await confirmThen('zhiying_project_delete', { id: 'p1' }, () => json({}));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(paths(recorder), ['/api/projects/p1']);
  assert.equal(recorder.calls.at(-1)?.method, 'DELETE');
  assert.ok(token.startsWith('v1.'), '令牌应带版本前缀');
});

test('条件敏感：retry 仅 mode=restart 需要确认', async () => {
  const step = await call('zhiying_project_retry', { id: 'p1', mode: 'step' });
  assert.equal(step.result.ok, true, '从失败步骤继续不是破坏性操作');
  assert.equal(step.recorder.calls[0].method, 'POST');

  const restart = await call('zhiying_project_retry', { id: 'p1', mode: 'restart' });
  assert.equal(restart.result.ok, false);
  assert.ok(!restart.result.ok && restart.result.error.code === 'confirmationRequired');

  const confirmed = await confirmThen('zhiying_project_retry', { id: 'p1', mode: 'restart' });
  assert.equal(confirmed.result.ok, true, JSON.stringify(confirmed.result));
  assert.equal(confirmed.recorder.calls.at(-1)?.method, 'POST');
});

test('条件敏感：渲染任务 restart 需确认，resume 不需要', async () => {
  const resume = await call('zhiying_job_retry', { id: 'j1', mode: 'resume' });
  assert.equal(resume.result.ok, true);

  const restart = await call('zhiying_job_retry', { id: 'j1', mode: 'restart' });
  assert.equal(restart.result.ok, false);
  assert.ok(!restart.result.ok && restart.result.error.code === 'confirmationRequired');
});

test('条件敏感：保存分镜只在删场景/清空时要求确认', async () => {
  const current = () => json({ name: 'p', storyboard: { scenes: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] } });

  // 场景数不变：普通编辑，直接 PUT。
  const same = await call('zhiying_storyboard_save', { id: 'p1', storyboard: { scenes: [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }] } }, current);
  assert.equal(same.result.ok, true);
  assert.equal(same.recorder.calls.at(-1)?.method, 'PUT');

  // 场景变少：会删除场景，必须确认。
  const fewer = await call('zhiying_storyboard_save', { id: 'p1', storyboard: { scenes: [{ id: 'a' }] } }, current);
  assert.equal(fewer.result.ok, false);
  assert.ok(!fewer.result.ok && fewer.result.error.code === 'confirmationRequired');
  assert.ok(!fewer.result.ok && /删除 2 个场景/.test(fewer.result.error.message), '预览要说明会删几个场景');
  assert.equal(fewer.recorder.calls.at(-1)?.method, 'GET', '不得发出 PUT');

  // 清空全部场景：必须确认。
  const cleared = await call('zhiying_storyboard_save', { id: 'p1', storyboard: { scenes: [] } }, current);
  assert.equal(cleared.result.ok, false);
  assert.ok(!cleared.result.ok && /清空 3 个现有场景/.test(cleared.result.error.message));

  // 拿到令牌后可以清空（页面也允许保存空分镜）。
  const clearedOk = await confirmThen('zhiying_storyboard_save', { id: 'p1', storyboard: { scenes: [] } }, current);
  assert.equal(clearedOk.result.ok, true, JSON.stringify(clearedOk.result));
  assert.equal(clearedOk.recorder.calls.at(-1)?.method, 'PUT');
});

test('requiresConfirm 支持异步谓词并把上下文传进去', async () => {
  assert.equal(await requiresConfirm(undefined, {}, {}), false);
  assert.equal(await requiresConfirm(false, {}, {}), false);
  assert.equal(await requiresConfirm(true, {}, {}), true);
  assert.equal(await requiresConfirm(args => args.mode === 'restart', { mode: 'restart' }, {}), true);
  assert.equal(await requiresConfirm(args => args.mode === 'restart', { mode: 'step' }, {}), false);
  assert.equal(await requiresConfirm(async (_args, ctx) => ctx === 42, {}, 42), true, '异步谓词也应被 await');
});

test('预览本身失败时仍然拒绝执行，而不是放行', async () => {
  // 预览需要读项目，这里让上游 500，预览拿不到数据。
  const recorder = recordingFetch(() => json({ error: '服务器错误' }, 500));
  const result = await callTool(context(recorder, TOKEN, 5_000, undefined, DESTRUCTIVE), GUARD, TOKEN, 'zhiying_project_delete', { id: 'p1' });
  assert.equal(result.ok, false);
  assert.ok(!result.ok && result.error.code === 'confirmationRequired', '预览失败也必须拒绝');
  assert.equal(recorder.calls[0].method, 'GET');
  assert.ok(!recorder.calls.some(call_ => call_.method === 'DELETE'));
});
