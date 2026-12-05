/**
 * #337-4 安全：token 缺失拒绝启动、每请求校验、令牌不外泄。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { McpConfigError, DEFAULT_API_BASE, readMcpConfig, redactToken } from '../src/config.js';
import { createTokenGuard, TOKEN_INVALID_MESSAGE } from '../src/auth.js';
import { callTool, createServer } from '../src/server.js';
import { ApiClient } from '../src/api.js';
import { ConfirmationGate } from '../src/confirmation.js';
import { absentRegistry } from './helpers.js';
import { TOOLS, type ToolContext } from '../src/registry.js';

const SECRET = 's3cr3t-token-value';

function env(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return { ...overrides } as NodeJS.ProcessEnv;
}

test('启动必须提供非空 ZHIYING_MCP_TOKEN', () => {
  assert.throws(() => readMcpConfig(env()), (error: unknown) => {
    assert.ok(error instanceof McpConfigError, '应当抛 McpConfigError');
    assert.match((error as Error).message, /ZHIYING_MCP_TOKEN/);
    assert.match((error as Error).message, /拒绝以空令牌启动/);
    return true;
  });

  // 空串、纯空白、只有制表符都算缺失。
  for (const blank of ['', '   ', '\t\n']) {
    assert.throws(() => readMcpConfig(env({ ZHIYING_MCP_TOKEN: blank })), McpConfigError, `空白令牌应当被拒绝：${JSON.stringify(blank)}`);
  }

  assert.throws(() => readMcpConfig(env({ ZHIYING_MCP_TOKEN: undefined })), McpConfigError);
});

test('合法令牌启动成功，API 地址可覆盖且去掉尾部斜杠', () => {
  const config = readMcpConfig(env({ ZHIYING_MCP_TOKEN: `  ${SECRET}  ` }));
  assert.equal(config.token, SECRET, '启动时应去除首尾空白');
  assert.equal(config.apiBase, DEFAULT_API_BASE, '未配置时使用默认本机地址');
  assert.ok(config.timeoutMs >= 1000);

  const custom = readMcpConfig(env({ ZHIYING_MCP_TOKEN: SECRET, ZHIYING_API_BASE: 'http://localhost:3000///' }));
  assert.equal(custom.apiBase, 'http://localhost:3000', '尾部斜杠应被去掉');

  // 非法超时值回落到默认值，而不是让服务器带着 0ms 超时跑。
  const badTimeout = readMcpConfig(env({ ZHIYING_MCP_TOKEN: SECRET, ZHIYING_MCP_TIMEOUT_MS: 'not-a-number' }));
  assert.equal(badTimeout.timeoutMs, 30_000);
});

test('redactToken 把令牌从任何文本里抹掉', () => {
  assert.equal(redactToken(`token=${SECRET} is bad`, SECRET), 'token=*** is bad');
  assert.equal(redactToken(`twice ${SECRET} and ${SECRET}`, SECRET), 'twice *** and ***');
  assert.equal(redactToken('no secret here', SECRET), 'no secret here');
  assert.equal(redactToken('anything', ''), 'anything', '空令牌不应造成死循环');
});

test('createTokenGuard 恒定时间比对：同值通过，异值/空值拒绝', () => {
  const guard = createTokenGuard(SECRET);
  assert.equal(guard(SECRET), true);
  assert.equal(guard(`${SECRET}x`), false);
  assert.equal(guard(SECRET.slice(0, -1)), false);
  assert.equal(guard(''), false);
  assert.equal(guard('a-much-longer-token-that-changes-the-length'), false);

  // 不同长度的候选也不能抛异常，只是返回 false。
  const emptyGuard = createTokenGuard('');
  assert.equal(emptyGuard(''), true);
  assert.equal(emptyGuard(SECRET), false);
});

test('callTool 每次请求都校验令牌，令牌不符直接拒绝且不发请求', async () => {
  const guard = createTokenGuard(SECRET);
  let fetches = 0;
  const ctx: ToolContext = {
    api: new ApiClient('http://127.0.0.1:3000', 5_000, SECRET, async () => {
      fetches += 1;
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    }),
    confirmation: new ConfirmationGate(SECRET),
    tokens: absentRegistry(),
  };

  const wrong = await callTool(ctx, guard, 'rotated-token', 'zhiying_project_list', {});
  assert.equal(wrong.ok, false);
  assert.ok(!wrong.ok && wrong.error.code === 'unauthorized');
  assert.ok(!wrong.ok && wrong.error.message === TOKEN_INVALID_MESSAGE);
  assert.equal(fetches, 0, '令牌无效时不得发起任何上游请求');

  const cleared = await callTool(ctx, guard, '', 'zhiying_project_list', {});
  assert.equal(cleared.ok, false, '运行期被清空的令牌同样拒绝');

  const right = await callTool(ctx, guard, SECRET, 'zhiying_project_list', {});
  assert.equal(right.ok, true, '令牌正确时正常执行');
  assert.equal(fetches, 1);
});

test('createServer 能创建并暴露 tools 能力', () => {
  const config = readMcpConfig(env({ ZHIYING_MCP_TOKEN: SECRET }));
  const server = createServer({ config, fetchImpl: async () => new Response('{}', { status: 200 }) });
  assert.ok(server, '服务器应能创建');
  assert.ok(TOOLS.length > 0);
  // 令牌只活在 config 闭包里；任何工具结果都不该带出它（见 errors.test 的脱敏断言）。
  assert.ok(!JSON.stringify(TOOLS).includes(SECRET), '工具注册表里不得出现令牌');
});
