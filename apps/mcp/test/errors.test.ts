/**
 * #337-3 异常：HTTP 错误、超时、服务不可用的映射，以及令牌不外泄。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { ApiClient, CONFIRMATION_HEADER } from '../src/api.js';
import { LONG_TIMEOUT_MS, resolveTimeoutMs } from '../src/config.js';
import { ERROR_CODES } from '../src/result.js';
import { json, recordingFetch } from './helpers.js';

const SECRET = 'leaky-secret-token';

function client(recorder: ReturnType<typeof recordingFetch>, timeoutMs = 5_000) {
  return new ApiClient('http://127.0.0.1:3000', timeoutMs, SECRET, recorder.fetchImpl);
}

test('非 2xx 映射为 http_error，带状态码与服务端中文消息', async () => {
  const notFound = recordingFetch(() => json({ error: '项目不存在' }, 404));
  const result = await client(notFound).request('GET', '/api/projects/nope');
  assert.equal(result.ok, false);
  assert.ok(!result.ok);
  assert.equal(result.error.code, ERROR_CODES.httpError);
  assert.equal(result.error.message, '项目不存在');
  assert.equal(result.error.details?.status, 404);

  // { error: { message } } 与 { message } 两种既有形态也要能读出来。
  const nested = recordingFetch(() => json({ error: { message: '保存冲突，请刷新后重试' } }, 409));
  const nestedResult = await client(nested).request('PUT', '/api/projects/x/storyboard');
  assert.ok(!nestedResult.ok && nestedResult.error.message === '保存冲突，请刷新后重试');
  assert.equal(nestedResult.error.details?.status, 409);

  const plain = recordingFetch(() => json({ message: '请求内容不是有效 JSON' }, 400));
  const plainResult = await client(plain).request('PATCH', '/api/projects/x');
  assert.ok(!plainResult.ok && plainResult.error.message === '请求内容不是有效 JSON');

  // 没有可读消息时给出中文兜底，而不是把空串抛给客户端。
  const empty = recordingFetch(() => new Response('', { status: 500 }));
  const emptyResult = await client(empty).request('GET', '/api/tasks');
  assert.ok(!emptyResult.ok && /HTTP 500/.test(emptyResult.error.message));
});

test('服务端返回的 code 透传到 details.serverCode', async () => {
  const recorder = recordingFetch(() => json({ ok: false, error: '任务状态已变化', code: 'invalid_transition' }, 409));
  const result = await client(recorder).request('POST', '/api/jobs/j1/pause');
  assert.ok(!result.ok);
  assert.equal(result.error.details?.serverCode, 'invalid_transition');
});

test('连接失败映射为 service_unavailable 并提示启动服务', async () => {
  const recorder = recordingFetch();
  const failing = new ApiClient('http://127.0.0.1:3000', 5_000, SECRET, async () => {
    throw new TypeError('fetch failed');
  });
  const result = await failing.request('GET', '/api/tasks');
  assert.equal(result.ok, false);
  assert.ok(!result.ok);
  assert.equal(result.error.code, ERROR_CODES.serviceUnavailable);
  assert.match(result.error.message, /无法连接本地服务/);
  assert.match(result.error.message, /Web 服务正在运行/);
  assert.equal(result.error.details?.apiBase, 'http://127.0.0.1:3000');
  assert.equal(recorder.calls.length, 0);
});

test('超时映射为 timeout 且带上限说明', async () => {
  const slow = new ApiClient('http://127.0.0.1:3000', 25, SECRET, (_url, init) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        const error = new Error('This operation was aborted');
        error.name = 'AbortError';
        reject(error);
      });
    }));

  const result = await slow.request('GET', '/api/tasks');
  assert.equal(result.ok, false);
  assert.ok(!result.ok);
  assert.equal(result.error.code, ERROR_CODES.timeout);
  assert.match(result.error.message, /超时/);
  assert.match(result.error.message, /25ms/);
});

test('单次请求可以覆盖超时（长接口不会被 30s 默认值掐断）', async () => {
  const hangs = (_url: string, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        const error = new Error('This operation was aborted');
        error.name = 'AbortError';
        reject(error);
      });
    });
  // 客户端默认 30s，但这次调用只要 40ms——覆盖必须生效，否则长接口永远等不到。
  const client = new ApiClient('http://127.0.0.1:3000', 30_000, SECRET, hangs);
  const started = Date.now();
  const result = await client.request('POST', '/api/projects/p1/voice/generate', { timeoutMs: 40 });
  const elapsed = Date.now() - started;
  assert.equal(result.ok, false);
  assert.ok(!result.ok && result.error.code === ERROR_CODES.timeout);
  assert.match(result.error.message, /40ms/, '超时消息应反映本次实际使用的预算');
  assert.ok(elapsed < 5_000, `覆盖未生效，实际等待 ${elapsed}ms`);
});

test('resolveTimeoutMs：显式值优先、越界被钳制、非法值回落', () => {
  // 显式入参 > 工具默认 > 服务端默认
  assert.equal(resolveTimeoutMs(120_000, 600_000, 30_000), 120_000);
  assert.equal(resolveTimeoutMs(undefined, 600_000, 30_000), 600_000, '长工具用 600s');
  assert.equal(resolveTimeoutMs(undefined, undefined, 30_000), 30_000, '短工具用 30s');

  // 钳制到 [1000, 7200000]，防止 0ms 立即中止或无限等待
  assert.equal(resolveTimeoutMs(1, undefined, 30_000), 1_000);
  assert.equal(resolveTimeoutMs(0, undefined, 30_000), 1_000, '0 不能造成立即 abort');
  assert.equal(resolveTimeoutMs(-5000, undefined, 30_000), 1_000);
  assert.equal(resolveTimeoutMs(99 * 60 * 60 * 1000, undefined, 30_000), 2 * 60 * 60 * 1000, '上限对齐 2h 合成空闲超时');

  // 非数值（字符串/NaN/null）回落到工具默认，而不是抛错
  assert.equal(resolveTimeoutMs('600000', undefined, 30_000), 30_000);
  assert.equal(resolveTimeoutMs(Number.NaN, 600_000, 30_000), 600_000);
  assert.equal(resolveTimeoutMs(null, undefined, 30_000), 30_000);

  // 长工具默认值本身必须 >=600s（契约下限）
  assert.ok(LONG_TIMEOUT_MS >= 600_000, `LONG_TIMEOUT_MS=${LONG_TIMEOUT_MS} 低于契约要求的 600s`);
});

test('任何错误消息里都不会出现令牌', async () => {
  // 服务端最坏情况：把收到的令牌原样回显。
  const echo = recordingFetch(() => json({ error: `unauthorized: ${SECRET}` }, 401));
  const echoed = await client(echo).request('GET', '/api/tasks');
  assert.ok(!echoed.ok);
  assert.ok(!echoed.error.message.includes(SECRET), '回显的令牌必须被抹掉');
  assert.match(echoed.error.message, /\*\*\*/);

  // 连接错误里带令牌同样要抹掉。
  const leaky = new ApiClient('http://127.0.0.1:3000', 5_000, SECRET, async () => {
    throw new Error(`connect ECONNREFUSED with ${SECRET}`);
  });
  const failed = await leaky.request('GET', '/api/tasks');
  assert.ok(!failed.ok && !failed.error.message.includes(SECRET));
});

test('409 confirmation_required 自动带 x-confirmation 重试一次', async () => {
  const token = 'v1.web-issued-token';
  let round = 0;
  const recorder = recordingFetch(() => {
    round += 1;
    if (round === 1) {
      return json({ error: '删除项目需要确认', code: 'confirmation_required', reason: 'missing', operation: 'project.delete', confirmationToken: token, expiresAt: Date.now() + 600_000 }, 409);
    }
    return json({ ok: true, deleted: true });
  });

  const client = new ApiClient('http://127.0.0.1:3000', 5_000, SECRET, recorder.fetchImpl);
  const result = await client.request('DELETE', '/api/projects/p1', { json: { id: 'p1' } });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(recorder.calls.length, 2, '应当恰好重试一次');
  assert.equal(recorder.calls[0]!.headers[CONFIRMATION_HEADER], undefined, '首次请求不带确认头');
  assert.equal(recorder.calls[1]!.headers[CONFIRMATION_HEADER], token, '重试必须原样带上服务端签发的令牌');
  assert.equal(recorder.calls[1]!.body, recorder.calls[0]!.body, '重试必须回放完全相同的请求体');
  assert.equal(recorder.calls[1]!.method, 'DELETE');
  assert.equal(recorder.calls[1]!.url, recorder.calls[0]!.url);
});

test('重试仍被拒时只重试一次并如实报错（reason/operation 透出）', async () => {
  const recorder = recordingFetch(() =>
    json({ error: '确认凭据已被使用过', code: 'confirmation_required', reason: 'replayed', operation: 'project.delete', confirmationToken: 'v1.stale' }, 409));

  const client = new ApiClient('http://127.0.0.1:3000', 5_000, SECRET, recorder.fetchImpl);
  const result = await client.request('DELETE', '/api/projects/p1', { json: { id: 'p1' } });

  assert.equal(result.ok, false);
  assert.ok(!result.ok);
  assert.equal(result.error.code, ERROR_CODES.httpError);
  assert.equal(result.error.details?.serverCode, 'confirmation_required');
  assert.equal(result.error.details?.reason, 'replayed');
  assert.equal(result.error.details?.operation, 'project.delete');
  assert.equal(result.error.details?.status, 409);
  assert.match(result.error.message, /已被使用过/);
  assert.equal(recorder.calls.length, 2, '不得无限重试');
});

test('普通 409（非法状态转换/锁冲突）不触发重试', async () => {
  const recorder = recordingFetch(() => json({ ok: false, error: '任务当前状态为「completed」，不能取消', code: 'invalid_transition' }, 409));
  const client = new ApiClient('http://127.0.0.1:3000', 5_000, SECRET, recorder.fetchImpl);
  const result = await client.request('POST', '/api/jobs/j1/cancel');

  assert.equal(result.ok, false);
  assert.ok(!result.ok);
  assert.equal(result.error.details?.serverCode, 'invalid_transition');
  assert.equal(result.error.details?.reason, undefined, '普通 409 没有确认语义');
  assert.equal(recorder.calls.length, 1, '没有 confirmationToken 就绝不重试');
  assert.equal(recorder.calls[0]!.headers[CONFIRMATION_HEADER], undefined);
});

test('409 有 code 但缺 confirmationToken 时不重试', async () => {
  const recorder = recordingFetch(() => json({ error: '项目有正在运行的任务', code: 'confirmation_required' }, 409));
  const client = new ApiClient('http://127.0.0.1:3000', 5_000, SECRET, recorder.fetchImpl);
  const result = await client.request('DELETE', '/api/projects/p1');

  assert.equal(result.ok, false);
  assert.equal(recorder.calls.length, 1, '缺令牌无法重试，只报一次');
  assert.ok(!result.ok && result.error.details?.serverCode === 'confirmation_required');
});

test('2xx 成功路径不受影响：不会凭空多发一次请求', async () => {
  const recorder = recordingFetch(() => json({ ok: true, job: { id: 'j1' } }, 200));
  const client = new ApiClient('http://127.0.0.1:3000', 5_000, SECRET, recorder.fetchImpl);
  const result = await client.request('POST', '/api/jobs/j1/pause', { json: {} });

  assert.equal(result.ok, true);
  assert.equal(recorder.calls.length, 1);
  assert.equal(recorder.calls[0]!.headers[CONFIRMATION_HEADER], undefined);
});

test('2xx 但上游自报 ok:false 时不得误报成功', async () => {
  // #339 的 pause/resume/cancel 就是这种形状：成功 200 {ok:true, job}，失败 4xx {ok:false,...}。
  const refused = recordingFetch(() => json({ ok: false, error: '任务当前状态为「completed」，不能暂停', code: 'invalid_transition' }, 200));
  const result = await client(refused).request('POST', '/api/jobs/j1/pause');
  assert.equal(result.ok, false, '上游 ok:false 必须传导为失败');
  assert.ok(!result.ok);
  assert.equal(result.error.message, '任务当前状态为「completed」，不能暂停');
  assert.equal(result.error.details?.serverCode, 'invalid_transition');
  assert.equal(result.error.details?.status, 200);

  // 无 code 的 ok:false 也要失败，消息走兜底中文。
  const bare = recordingFetch(() => json({ ok: false, error: '任务不存在' }, 200));
  const bareResult = await client(bare).request('POST', '/api/jobs/j1/resume');
  assert.ok(!bareResult.ok && bareResult.error.message === '任务不存在');

  // ok:true 与不含 ok 字段的普通载荷照常成功。
  const succeeded = recordingFetch(() => json({ ok: true, job: { id: 'j1', status: 'pausing' } }, 200));
  const successResult = await client(succeeded).request('POST', '/api/jobs/j1/pause');
  assert.equal(successResult.ok, true);

  const plain = recordingFetch(() => json({ tasks: [], active: 0 }, 200));
  const plainResult = await client(plain).request('GET', '/api/tasks');
  assert.equal(plainResult.ok, true, '没有 ok 字段的载荷不受影响');
});

test('2xx 的 JSON 与非 JSON 响应都能读取', async () => {
  const okRecorder = recordingFetch(() => json({ tasks: [], active: 0 }));
  const parsed = await client(okRecorder).request('GET', '/api/tasks');
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.data, { tasks: [], active: 0 });

  // 字幕导出返回 text/plain，按原文返回。
  const textRecorder = recordingFetch(() => new Response('1\n00:00:00,000 --> 00:00:01,000\n你好\n', { status: 200 }));
  const text = await client(textRecorder).request('GET', '/api/projects/p1/subtitles');
  assert.equal(text.ok, true);
  assert.match(String((text.data as { body?: string }).body), /你好/);
});

test('query 参数会被正确拼接，空值与对象被跳过', () => {
  const api = new ApiClient('http://127.0.0.1:3000', 1000, SECRET, async () => json({}));
  assert.equal(api.url('/api/tasks', { status: 'active', limit: 100 }), 'http://127.0.0.1:3000/api/tasks?status=active&limit=100');
  assert.equal(api.url('/api/tasks', { status: '', limit: undefined, skip: null }), 'http://127.0.0.1:3000/api/tasks', '空值不参与拼接');
  assert.equal(api.url('/api/tasks', { nested: { a: 1 } }), 'http://127.0.0.1:3000/api/tasks', '对象不参与拼接');
  assert.equal(api.url('api/projects', {}), 'http://127.0.0.1:3000/api/projects', '缺少前导斜杠也能补上');
  assert.equal(api.url('/api/projects', { q: '量子 计算' }), 'http://127.0.0.1:3000/api/projects?q=%E9%87%8F%E5%AD%90+%E8%AE%A1%E7%AE%97');
});
