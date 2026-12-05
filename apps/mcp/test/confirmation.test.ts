/**
 * #368 破坏性操作确认门：参数绑定 + 时效 + 单次使用。
 *
 * 覆盖契约要求的四类攻击面：参数替换、过期确认、跨项目越权、并发重放，
 * 外加签名伪造与跨工具重用。全部走真实 callTool 路径（不只是纯函数）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CONFIRM_TOKEN_TTL_MS,
  ConfirmationGate,
  canonicalArgs,
  scopeOf,
} from '../src/confirmation.js';
import { callTool } from '../src/server.js';
import { createTokenGuard } from '../src/auth.js';
import { context, json, recordingFetch, registryWithToken } from './helpers.js';

const GUARD = createTokenGuard('test-token');
const TOKEN = 'test-token';
const SECRET = 'gate-secret';
/** 破坏性工具需要 destructive 档（#455）；legacy readwrite 会在确认门之前就拒绝。 */
const DESTRUCTIVE = registryWithToken(TOKEN, { tier: 'destructive' });

/** Fetch that records and always answers 200 with the given payload. */
function okFetch(payload: unknown = { ok: true, deleted: true }) {
  return recordingFetch(() => json(payload));
}

/** Drive one refusal and return the token the server issued for it. */
async function tokenFor(name: string, args: Record<string, unknown>, gate: ConfirmationGate, respond?: Parameters<typeof recordingFetch>[0]) {
  const recorder = recordingFetch(respond ?? (() => json({ name: '演示项目', storyboard: { scenes: [] } })));
  const ctx = context(recorder, TOKEN, 5_000, gate, DESTRUCTIVE);
  const result = await callTool(ctx, GUARD, TOKEN, name, args);
  assert.equal(result.ok, false, `应被拒绝：${JSON.stringify(result)}`);
  const token = (result as { error: { details?: { confirmationToken?: string } } }).error.details?.confirmationToken;
  assert.ok(token, '拒绝时必须签发令牌');
  return token;
}

/** Works for both ToolResult (`error.details.reason`) and Verification (`reason`). */
function reasonOf(result: { ok: boolean }): string | undefined {
  if (result.ok) return undefined;
  const shaped = result as unknown as { reason?: string; error?: { details?: { reason?: string } } };
  return shaped.reason ?? shaped.error?.details?.reason;
}

// ---------------------------------------------------------------------------
// 1. 参数替换
// ---------------------------------------------------------------------------

test('#368 参数替换：确认后改动任一参数即失效', async () => {
  const gate = new ConfirmationGate(SECRET);
  const recorder = okFetch();
  const ctx = context(recorder, TOKEN, 5_000, gate, DESTRUCTIVE);

  // 先为「清理路径 A」取得确认。
  const issued = gate.issue('zhiying_project_storage_clean', { id: 'p1', paths: ['projects/p1/assets/a.png'] });
  assert.ok(issued.token.startsWith('v1.'));

  // 原样回传 → 放行。
  const good = await callTool(ctx, GUARD, TOKEN, 'zhiying_project_storage_clean', {
    id: 'p1',
    paths: ['projects/p1/assets/a.png'],
    confirm: issued.token,
  });
  assert.equal(good.ok, true, JSON.stringify(good));

  // 换成另一个文件 → 必须失效（bait-and-switch）。
  const swapped = await callTool(ctx, GUARD, TOKEN, 'zhiying_project_storage_clean', {
    id: 'p1',
    paths: ['projects/p1/assets/b.png'],
    confirm: issued.token,
  });
  assert.equal(swapped.ok, false, '改参后的旧确认不得放行');
  assert.equal(reasonOf(swapped), 'args');
  const deletes = recorder.calls.filter(call_ => call_.method === 'DELETE');
  assert.equal(deletes.length, 1, '只有原参数那次真正执行了删除');
});

test('#368 令牌只绑定参数值，不绑定键顺序', async () => {
  const gate = new ConfirmationGate(SECRET);
  const token = gate.issue('zhiying_project_storage_clean', { id: 'p1', paths: ['a'] });
  const verdict = gate.verify(token.token, 'zhiying_project_storage_clean', { paths: ['a'], id: 'p1' });
  assert.equal(verdict.ok, true, '语义相同的参数应通过');
  // 嵌套对象同样按 key 排序后再哈希。
  assert.equal(canonicalArgs({ b: 1, a: { d: 2, c: 3 } }), canonicalArgs({ a: { c: 3, d: 2 }, b: 1 }));
  assert.equal(canonicalArgs({ id: 'p1', confirm: true }), canonicalArgs({ id: 'p1' }), 'confirm 字段不参与哈希');
});

// ---------------------------------------------------------------------------
// 2. 过期确认
// ---------------------------------------------------------------------------

test('#368 过期确认：超过时效立即失效', async () => {
  let now = 1_000_000;
  const gate = new ConfirmationGate(SECRET, { clock: () => now, ttlMs: 60_000 });
  const issued = gate.issue('zhiying_project_delete', { id: 'p1' });
  assert.equal(issued.expiresAt, 1_000_000 + 60_000);

  // 有效期内可用。
  now += 59_000;
  assert.equal(gate.verify(issued.token, 'zhiying_project_delete', { id: 'p1' }).ok, true);

  // 过期后不可用——注意上一步已消费该 jti，这里用新签发的令牌验证时效本身。
  const fresh = gate.issue('zhiying_project_delete', { id: 'p1' });
  now += 60_001;
  const verdict = gate.verify(fresh.token, 'zhiying_project_delete', { id: 'p1' });
  assert.equal(verdict.ok, false);
  assert.equal(reasonOf(verdict as { ok: boolean }), 'expired');

  // 默认时效是 10 分钟，且写进了拒绝载荷的说明里。
  assert.equal(CONFIRM_TOKEN_TTL_MS, 10 * 60_000);
});

test('#368 过期令牌经 callTool 返回可再取新令牌', async () => {
  let now = 5_000_000;
  const gate = new ConfirmationGate(SECRET, { clock: () => now, ttlMs: 1_000 });
  const stale = gate.issue('zhiying_project_delete', { id: 'p1' });
  now += 2_000;

  const recorder = okFetch();
  const ctx = context(recorder, TOKEN, 5_000, gate, DESTRUCTIVE);
  const result = await callTool(ctx, GUARD, TOKEN, 'zhiying_project_delete', { id: 'p1', confirm: stale.token });
  assert.equal(result.ok, false);
  assert.equal(reasonOf(result), 'expired');
  const replacement = (result as { error: { details?: { confirmationToken?: string } } }).error.details?.confirmationToken;
  assert.ok(replacement && replacement !== stale.token, '应签发新的令牌');
  assert.ok(!recorder.calls.some(call_ => call_.method === 'DELETE'), '过期确认不得执行');
});

// ---------------------------------------------------------------------------
// 3. 跨项目越权
// ---------------------------------------------------------------------------

test('#368 跨项目越权：A 项目的确认不能删 B 项目', async () => {
  const gate = new ConfirmationGate(SECRET);
  const token = gate.issue('zhiying_project_delete', { id: 'project-alpha' });
  assert.equal(scopeOf({ id: 'project-alpha' }), 'id:project-alpha');

  const recorder = okFetch();
  const ctx = context(recorder, TOKEN, 5_000, gate, DESTRUCTIVE);
  const result = await callTool(ctx, GUARD, TOKEN, 'zhiying_project_delete', { id: 'project-beta', confirm: token.token });
  assert.equal(result.ok, false, '不得越权');
  assert.equal(reasonOf(result), 'scope');
  assert.match((result as { error: { message: string } }).error.message, /另一个资源/);
  assert.ok(!recorder.calls.some(call_ => call_.method === 'DELETE'), '不得对 B 项目执行删除');
});

test('#368 换工具重用：删项目的确认不能拿去删素材', async () => {
  const gate = new ConfirmationGate(SECRET);
  const token = gate.issue('zhiying_project_delete', { id: 'p1' });

  const recorder = okFetch();
  const ctx = context(recorder, TOKEN, 5_000, gate, DESTRUCTIVE);
  const result = await callTool(ctx, GUARD, TOKEN, 'zhiying_asset_delete', { id: 'p1', path: 'projects/p1/assets/x.png', confirm: token.token });
  assert.equal(result.ok, false);
  assert.equal(reasonOf(result), 'tool');
  assert.ok(!recorder.calls.some(call_ => call_.method === 'DELETE'));
});

// ---------------------------------------------------------------------------
// 4. 并发重放
// ---------------------------------------------------------------------------

test('#368 并发重放：同一令牌同时用两次，只执行一次', async () => {
  const gate = new ConfirmationGate(SECRET);
  // 通过真实拒绝路径取令牌（和客户端拿到的完全一致）。
  const token = await tokenFor('zhiying_project_delete', { id: 'p1' }, gate);

  const recorder = okFetch();
  const ctx = context(recorder, TOKEN, 5_000, gate, DESTRUCTIVE);
  const [first, second] = await Promise.all([
    callTool(ctx, GUARD, TOKEN, 'zhiying_project_delete', { id: 'p1', confirm: token }),
    callTool(ctx, GUARD, TOKEN, 'zhiying_project_delete', { id: 'p1', confirm: token }),
  ]);

  const outcomes = [first, second];
  const passed = outcomes.filter(item => item.ok);
  assert.equal(passed.length, 1, `同一令牌只能成功一次，实际 ${passed.length} 次：${JSON.stringify(outcomes)}`);
  const refused = outcomes.find(item => !item.ok);
  assert.equal(reasonOf(refused!), 'replayed');
  assert.equal(recorder.calls.filter(call_ => call_.method === 'DELETE').length, 1, '上游只被删除了一次');
  assert.equal(gate.consumed, 1);
});

test('#368 顺序重放：用过一次后再次使用被拒', async () => {
  const gate = new ConfirmationGate(SECRET);
  const token = await tokenFor('zhiying_project_delete', { id: 'p1' }, gate);
  const recorder = okFetch();
  const ctx = context(recorder, TOKEN, 5_000, gate, DESTRUCTIVE);

  const once = await callTool(ctx, GUARD, TOKEN, 'zhiying_project_delete', { id: 'p1', confirm: token });
  assert.equal(once.ok, true);
  const twice = await callTool(ctx, GUARD, TOKEN, 'zhiying_project_delete', { id: 'p1', confirm: token });
  assert.equal(twice.ok, false);
  assert.equal(reasonOf(twice), 'replayed');
  assert.equal(recorder.calls.filter(call_ => call_.method === 'DELETE').length, 1);
});

// ---------------------------------------------------------------------------
// 签名与伪造
// ---------------------------------------------------------------------------

test('#368 令牌不可伪造：篡改载荷或签名一律 invalid', async () => {
  const gate = new ConfirmationGate(SECRET);
  const token = gate.issue('zhiying_project_delete', { id: 'p1' });
  const [version, payload, signature] = token.token.split('.') as [string, string, string];

  // 篡改参数哈希（把 scope 改成别的项目）
  const forgedPayload = Buffer.from(JSON.stringify({ v: 1, tool: 'zhiying_project_delete', args: 'x'.repeat(64), scope: 'id:victim', exp: Date.now() + 60_000, jti: 'abc' })).toString('base64url');
  const tampered = `${version}.${forgedPayload}.${signature}`;
  assert.equal(gate.verify(tampered, 'zhiying_project_delete', { id: 'p1' }).ok, false);

  // 篡改签名
  const flipped = signature.slice(0, -2) + (signature.endsWith('AA') ? 'BB' : 'AA');
  assert.equal(gate.verify(`${version}.${payload}.${flipped}`, 'zhiying_project_delete', { id: 'p1' }).ok, false);

  // 结构不对 / 空值 / 非字符串
  assert.equal(gate.verify('v1.a.b.c', 'zhiying_project_delete', { id: 'p1' }).ok, false);
  assert.equal(gate.verify('', 'zhiying_project_delete', { id: 'p1' }).ok, false);
  assert.equal(gate.verify(undefined, 'zhiying_project_delete', { id: 'p1' }).ok, false);
  assert.equal(gate.verify(null, 'zhiying_project_delete', { id: 'p1' }).ok, false);
  assert.equal(gate.verify(12345, 'zhiying_project_delete', { id: 'p1' }).ok, false);
});

test('#368 令牌只在签发它的实例内有效（不同密钥互不承认）', () => {
  const mine = new ConfirmationGate('secret-a');
  const other = new ConfirmationGate('secret-b');
  const token = mine.issue('zhiying_project_delete', { id: 'p1' });
  assert.equal(mine.verify(token.token, 'zhiying_project_delete', { id: 'p1' }).ok, true);
  assert.equal(other.verify(token.token, 'zhiying_project_delete', { id: 'p1' }).ok, false, '换一个 MCP 实例必须拒绝');
});

test('#368 拒绝载荷带影响面预览与令牌，执行层不依赖文本检测', async () => {
  const gate = new ConfirmationGate(SECRET);
  const recorder = recordingFetch(() => json({ name: '演示项目', storyboard: { scenes: [{}, {}, {}] } }));
  const ctx = context(recorder, TOKEN, 5_000, gate, DESTRUCTIVE);

  const result = await callTool(ctx, GUARD, TOKEN, 'zhiying_project_delete', { id: 'p1' });
  assert.equal(result.ok, false);
  assert.ok(!result.ok);
  assert.equal(result.error.code, 'confirmationRequired');
  const details = result.error.details as { confirmationToken: string; expiresAt: number; impact: { affected: string[] } };
  assert.ok(details.confirmationToken.startsWith('v1.'));
  assert.ok(details.expiresAt > Date.now(), '必须带有效期');
  assert.ok(details.impact.affected.includes('项目 演示项目'), '影响面预览保留');
  assert.ok(!recorder.calls.some(call_ => call_.method === 'DELETE'));
});

test('#368 两层门串联：MCP 确认通过后，Web 执行层 409 由 api.ts 自动带 x-confirmation 重试', async () => {
  const gate = new ConfirmationGate(SECRET);
  const mcpToken = await tokenFor('zhiying_project_delete', { id: 'p1' }, gate);

  // Web 执行层：第一次 409 + 自己的令牌，带上 x-confirmation 后放行。
  let round = 0;
  const recorder = recordingFetch(() => {
    round += 1;
    if (round === 1) {
      return json({ error: '删除项目需要确认', code: 'confirmation_required', reason: 'missing', operation: 'project.delete', confirmationToken: 'v1.web-issued' }, 409);
    }
    return json({ ok: true });
  });
  const ctx = context(recorder, TOKEN, 5_000, gate, DESTRUCTIVE);

  const result = await callTool(ctx, GUARD, TOKEN, 'zhiying_project_delete', { id: 'p1', confirm: mcpToken });
  assert.equal(result.ok, true, `两层门都过才应成功：${JSON.stringify(result)}`);

  const deletes = recorder.calls.filter(call_ => call_.method === 'DELETE');
  assert.equal(deletes.length, 2, '第一次 409 + 一次自动重试');
  assert.equal(deletes[0]!.headers['x-confirmation'], undefined, '首试不带 Web 确认头');
  assert.equal(deletes[1]!.headers['x-confirmation'], 'v1.web-issued', '重试原样带 Web 签发的令牌');
  assert.equal(deletes[1]!.body, deletes[0]!.body, '请求体完全一致');
});
