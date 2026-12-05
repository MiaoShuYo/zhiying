/**
 * #343 批量工具透传：MCP 只做参数组装与错误码透传，队列语义（占槽/失败隔离/取消重试）
 * 全在 web 侧 batch-queue（其 9/9 单测为语义权威），这里锁住两侧的接缝。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { ERROR_CODES } from '../src/result.js';
import { callTool } from '../src/server.js';
import { createTokenGuard } from '../src/auth.js';
import { context, json, recordingFetch } from './helpers.js';

function session(respond: () => Response = () => json({}, 201)) {
  const guard = createTokenGuard('t');
  const recorder = recordingFetch(respond);
  const ctx = context(recorder, 't');
  const run = (name: string, args: Record<string, unknown>) => callTool(ctx, guard, 't', name, args);
  return { run, recorder };
}

test('#343 zhiying_batch_submit 组装 POST /api/batches，可选字段缺省不发，201 rejected 原样透传', async () => {
  const rejected = [{ index: 1, projectId: 'p2', reason: '项目还没有分镜' }];
  const { run, recorder } = session(() => json({ batch: { id: 'bt1' }, rejected }, 201));

  const minimal = await run('zhiying_batch_submit', { items: [{ projectId: 'p1' }] });
  assert.equal(minimal.ok, true, JSON.stringify(minimal));
  assert.equal(recorder.calls[0]!.method, 'POST');
  assert.equal(recorder.calls[0]!.url.includes('/api/batches'), true);
  assert.deepEqual(
    JSON.parse(recorder.calls[0]!.body ?? '{}'),
    { items: [{ projectId: 'p1' }] },
    '省略的可选字段不得出现在请求体',
  );

  const full = await run('zhiying_batch_submit', {
    items: [{ projectId: 'p1', preset: 'draft' }],
    name: '夜跑批',
    priority: 10,
    concurrency: 2,
    templateId: 'tpl-1',
    allowIssues: true,
    confirmRisks: true,
  });
  assert.equal(full.ok, true, JSON.stringify(full));
  const body = JSON.parse(recorder.calls[1]!.body ?? '{}');
  assert.equal(body.name, '夜跑批');
  assert.equal(body.priority, 10);
  assert.equal(body.concurrency, 2);
  assert.equal(body.templateId, 'tpl-1');
  assert.equal(body.allowIssues, true);
  assert.equal(full.ok && JSON.stringify((full.data as { rejected?: unknown }).rejected), JSON.stringify(rejected), 'rejected 必须原样透传');
});

test('#343 status/cancel/retry 三条路由组装正确', async () => {
  const { run, recorder } = session(() => json({ batch: { id: 'bt1' } }));

  await run('zhiying_batch_status', { id: 'bt1' });
  await run('zhiying_batch_cancel', { id: 'bt1' });
  await run('zhiying_batch_retry', { id: 'bt1' });

  assert.deepEqual(
    recorder.calls.map(call => `${call.method} ${new URL(call.url).pathname}`),
    [
      'GET /api/batches/bt1',
      'POST /api/batches/bt1/cancel',
      'POST /api/batches/bt1/retry',
    ],
  );
});

test('#343 上游业务错误码原样透传（409 no_failed_items）', async () => {
  const { run } = session(() => json({ error: '没有失败的子任务可重试', code: 'no_failed_items' }, 409));

  const result = await run('zhiying_batch_retry', { id: 'bt1' });
  assert.equal(result.ok, false);
  assert.ok(!result.ok && result.error.code === ERROR_CODES.httpError);
  assert.equal((result.error.details as { serverCode?: string }).serverCode, 'no_failed_items');
  assert.equal((result.error.details as { status?: number }).status, 409);
  assert.match(result.error.message, /失败/);
});

test('#343 非法 items 一次报全（空数组 + 元素类型）', async () => {
  const { run } = session();

  const empty = await run('zhiying_batch_submit', { items: [] });
  assert.equal(empty.ok, false);
  assert.ok(!empty.ok && empty.error.code === ERROR_CODES.invalidArguments);
  assert.match(empty.error.message, /至少需要 1 项/);

  const bad = await run('zhiying_batch_submit', { items: ['p1'] });
  assert.equal(bad.ok, false);
  assert.ok(!bad.ok && /items\[0\]必须是对象类型/.test(bad.error.message));
});
