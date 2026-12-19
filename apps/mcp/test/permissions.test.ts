/**
 * #455 权限层级、撤销、资源归属与确认令牌的客户端绑定。
 *
 * 覆盖契约要求的矩阵：只读 / 导出 / 读写 / 删除 / 执行 / 跨项目 / 撤销即时生效 /
 * 审计脱敏，以及与 #368 的联动（低权限令牌不能靠确认门绕过权限）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  CAPABILITY_LABELS,
  EXECUTE_TOOLS,
  PERMISSION_TIERS,
  TIER_LADDER,
  capabilitiesOf,
  capabilityOf,
  isPermissionTier,
  minimumTierFor,
  tierAllows,
  tierLabel,
} from '../src/permissions.js';
import { TokenRegistry, hashToken } from '../src/token-registry.js';
import { callTool } from '../src/server.js';
import { createTokenGuard } from '../src/auth.js';
import { ERROR_CODES } from '../src/result.js';
import { TOOLS } from '../src/registry.js';
import { context, json, recordingFetch, registryWithToken } from './helpers.js';

// ---------------------------------------------------------------------------
// 档位模型
// ---------------------------------------------------------------------------

test('#455 四档是阶梯式：readonly ⊂ export ⊂ readwrite ⊂ destructive', () => {
  assert.deepEqual(PERMISSION_TIERS, ['readonly', 'export', 'readwrite', 'destructive']);
  assert.deepEqual(TIER_LADDER, ['readonly', 'export', 'readwrite', 'destructive']);

  // 每一档都包含前一档的全部能力（单调递增）
  for (let index = 1; index < TIER_LADDER.length; index += 1) {
    const lower = new Set(capabilitiesOf(TIER_LADDER[index - 1]!));
    const higher = new Set(capabilitiesOf(TIER_LADDER[index]!));
    for (const capability of lower) {
      assert.ok(higher.has(capability), `${TIER_LADDER[index]} 必须包含 ${TIER_LADDER[index - 1]} 的 ${capability}`);
    }
    assert.ok(higher.size > lower.size, `${TIER_LADDER[index]} 应比 ${TIER_LADDER[index - 1]} 多出能力`);
  }

  assert.deepEqual([...capabilitiesOf('readonly')], ['read']);
  assert.deepEqual([...capabilitiesOf('export')], ['read', 'export']);
  assert.deepEqual([...capabilitiesOf('readwrite')], ['read', 'export', 'write', 'execute']);
  assert.deepEqual([...capabilitiesOf('destructive')], ['read', 'export', 'write', 'execute', 'delete']);

  assert.equal(tierAllows('readonly', 'delete'), false);
  assert.equal(tierAllows('readwrite', 'delete'), false, '默认档绝不能删');
  assert.equal(tierAllows('destructive', 'delete'), true);
  assert.equal(minimumTierFor('delete'), 'destructive');
  assert.equal(minimumTierFor('read'), 'readonly');
  assert.equal(minimumTierFor('execute'), 'readwrite');
  assert.ok(isPermissionTier('readonly') && !isPermissionTier('root'));
  assert.match(tierLabel('export'), /导出/);
});

test('#455 每个工具都能分类出所需能力（新工具不会漏在保护之外）', () => {
  const seen = new Set<string>();
  for (const tool of TOOLS) {
    const capability = capabilityOf(tool);
    seen.add(capability);
    assert.ok(CAPABILITY_LABELS[capability], `${tool.name} 分类出未知能力 ${capability}`);
    // 破坏性工具一律归入 delete，档位检查绝不能成为放行漏洞。
    if (tool.sensitive) assert.equal(capability, 'delete', `${tool.name} 带 confirm 门却没归入 delete`);
    if (tool.route.startsWith('DELETE ')) assert.equal(capability, 'delete', `${tool.name} 是 HTTP DELETE 却没归入 delete`);
  }
  // 五类能力都必须有代表，否则矩阵测不全。
  for (const capability of ['read', 'export', 'write', 'execute', 'delete']) {
    assert.ok(seen.has(capability), `没有任何工具落在 ${capability} 类，分类规则失效`);
  }

  assert.equal(capabilityOf({ name: 'x', route: 'GET /api/projects' }), 'read');
  assert.equal(capabilityOf({ name: 'x', route: 'GET /api/projects', sensitive: true }), 'delete');
  assert.equal(capabilityOf({ name: 'x', route: 'POST /api/projects', sensitive: () => true }), 'delete');
  assert.equal(capabilityOf({ name: 'zhiying_output_url', route: 'GET /api/projects/{id}/output' }), 'export');
  assert.equal(capabilityOf({ name: 'zhiying_custom_thing', route: 'POST /api/x' }), 'write');
  assert.equal(capabilityOf({ name: 'zhiying_custom_thing', route: 'POST /api/x', capability: 'execute' }), 'execute', '显式覆盖优先');
});

test('#455 回归：GET 路由的执行类工具不得被降级成只读（QA #455 首轮缺陷）', async () => {
  // 这三个都是 GET，但会触发服务端实际工作；GET-first 的旧顺序把它们归成了 read，
  // 导致 readonly 档能代跑任务。执行类判定必须先于 GET 判定。
  const affected = ['zhiying_preflight_check', 'zhiying_render_estimate', 'zhiying_auto_status'];
  for (const name of affected) {
    const tool = TOOLS.find(entry => entry.name === name);
    assert.ok(tool, `缺少工具 ${name}`);
    assert.ok(tool!.route.startsWith('GET '), `${name} 应是 GET 路由（本回归的前提）`);
    assert.equal(capabilityOf(tool!), 'execute', `${name} 必须归入 execute 档，实际 ${capabilityOf(tool!)}`);
  }

  // 更一般地：EXECUTE_TOOLS 里的工具必须至少是 execute——同时带 confirm 门的
  // （project_retry / job_retry）会归入更高的 delete，那同样是正确且更保守的。
  const misclassified: string[] = [];
  for (const tool of TOOLS) {
    if (!EXECUTE_TOOLS.has(tool.name)) continue;
    const capability = capabilityOf(tool);
    if (capability !== 'execute' && capability !== 'delete') {
      misclassified.push(`${tool.name} → ${capability}`);
    }
  }
  assert.deepEqual(misclassified, [], `执行类工具被降级：\n${misclassified.join('\n')}`);

  // readonly 档对这三个必须 forbidden（与 QA 复现的预期一致）
  const { run } = session('tok-readonly-exec', { tier: 'readonly' });
  for (const [name, args] of [
    ['zhiying_preflight_check', { id: 'p1' }],
    ['zhiying_render_estimate', { id: 'p1' }],
    ['zhiying_auto_status', { projectId: 'p1' }],
  ] as const) {
    const result = await run(name, args);
    assert.equal(result.ok, false, `readonly 调 ${name} 应被拒`);
    assert.ok(!result.ok && result.error.code === ERROR_CODES.forbidden, name);
    assert.ok(!result.ok && (result.error.details as { requiredTier?: string }).requiredTier === 'readwrite', `${name} 应提示需要 readwrite`);
  }
});

// ---------------------------------------------------------------------------
// 注册表：签发、校验、撤销、过期
// ---------------------------------------------------------------------------

test('#455 无注册表文件时保持 V1.9.3 行为（默认 readwrite，零迁移）', () => {
  const registry = new TokenRegistry(join(tmpdir(), `m2v-absent-${Math.random()}.json`));
  const verified = registry.verify('whatever-token');
  assert.equal(verified.ok, true);
  assert.ok(verified.ok);
  assert.equal(verified.grant.tier, 'readwrite');
  assert.equal(verified.grant.clientId, 'legacy', '无注册表时给一个具名的兜底客户端标识');
  assert.equal(verified.grant.projects, null);
});

test('#455 签发的令牌只落哈希，明文绝不写盘', () => {
  const dir = mkdtempSync(join(tmpdir(), 'm2v-issue-'));
  try {
    const path = join(dir, 'mcp-tokens.json');
    const registry = new TokenRegistry(path);
    const { record, token } = registry.issue({ name: 'qa', tier: 'readonly', clientId: 'karenwell', ttlMs: 60_000 });

    assert.ok(token.startsWith('mcp_'), '应签发新令牌');
    const raw = readFileSync(path, 'utf8');
    assert.ok(!raw.includes(token), '注册表里绝不能出现明文令牌');
    assert.ok(raw.includes(hashToken(token)), '应保存哈希');
    assert.equal(record.tier, 'readonly');
    assert.ok(record.expiresAt, '带 ttl 时必须写过期时间');

    // 新进程（同文件）也能校验通过
    const reopened = new TokenRegistry(path);
    const verified = reopened.verify(token);
    assert.equal(verified.ok, true);
    assert.ok(verified.ok);
    assert.equal(verified.grant.tier, 'readonly');
    assert.equal(verified.grant.clientId, 'karenwell');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#455 撤销即时生效：同实例下一次调用就拒绝', () => {
  const dir = mkdtempSync(join(tmpdir(), 'm2v-revoke-'));
  try {
    const path = join(dir, 'mcp-tokens.json');
    const registry = new TokenRegistry(path);
    const { record, token } = registry.issue({ name: 'temp', tier: 'destructive', clientId: 'c1' });

    assert.equal(registry.verify(token).ok, true, '撤销前必须可用');
    assert.equal(registry.revoke(record.id), true);

    // 同一个实例、同一个文件——不重启、不刷新缓存，下一次 verify 立即失败。
    const after = registry.verify(token);
    assert.equal(after.ok, false);
    assert.ok(!after.ok && after.reason === 'revoked');
    assert.match(after.message, /已被撤销/);

    // 幂等
    assert.equal(registry.revoke(record.id), false);
    assert.equal(registry.verify(token).ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#455 过期、未知令牌、损坏注册表一律拒绝（失败关闭）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'm2v-expire-'));
  try {
    const path = join(dir, 'mcp-tokens.json');
    const registry = new TokenRegistry(path);
    const { token } = registry.issue({ name: 'old', tier: 'readwrite', clientId: 'c' });

    // 过期：直接把记录改成已过期
    const file = JSON.parse(readFileSync(path, 'utf8')) as { tokens: { expiresAt: string }[] };
    file.tokens[0]!.expiresAt = new Date(Date.now() - 1000).toISOString();
    writeFileSync(path, JSON.stringify(file, null, 2));
    const expired = registry.verify(token);
    assert.equal(expired.ok, false);
    assert.ok(!expired.ok && expired.reason === 'expired');

    // 未知令牌
    const unknown = registry.verify('mcp_not-registered-at-all');
    assert.equal(unknown.ok, false);
    assert.ok(!unknown.ok && unknown.reason === 'unknown');

    // 损坏的注册表不能退化成「全部放行」
    writeFileSync(path, '{ not json');
    const corrupt = registry.verify(token);
    assert.equal(corrupt.ok, false, '注册表损坏必须失败关闭');
    assert.ok(!corrupt.ok && corrupt.reason === 'unknown');

    // 档位字段非法也拒绝
    const badTier = { version: 1, tokens: [{ id: 'x', name: 'x', sha256: hashToken(token), tier: 'godmode', clientId: 'c', createdAt: new Date().toISOString() }] };
    writeFileSync(path, JSON.stringify(badTier, null, 2));
    const invalid = registry.verify(token);
    assert.equal(invalid.ok, false, '非法档位必须拒绝');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 通过 callTool 的权限矩阵
// ---------------------------------------------------------------------------

function session(token: string, overrides: Parameters<typeof registryWithToken>[1] = {}) {
  const registry = registryWithToken(token, overrides);
  const recorder = recordingFetch(() => json({ ok: true, id: 'p1', name: '示例', status: 'completed', storyboard: { scenes: [] }, jobs: [] }));
  const guard = createTokenGuard(token);
  const ctx = context(recorder, token, 5_000, undefined, registry);
  const run = (name: string, args: Record<string, unknown> = {}) => callTool(ctx, guard, token, name, args);
  return { run, recorder, registry };
}

test('#455 只读档：能读、不能写、不能执行、不能导出、不能删', async () => {
  const { run, recorder } = session('tok-readonly', { tier: 'readonly' });

  assert.equal((await run('zhiying_project_list')).ok, true, '只读必须能读');
  assert.equal((await run('zhiying_project_get', { id: 'p1' })).ok, true, '只读必须能读');

  const write = await run('zhiying_project_rename', { id: 'p1', name: '新名字' });
  assert.equal(write.ok, false);
  assert.ok(!write.ok && write.error.code === ERROR_CODES.forbidden);
  assert.match(write.error.message, /readonly/);
  assert.match(write.error.message, /至少需要 readwrite/, '要告诉调用方缺哪一档');

  const execute = await run('zhiying_render_start', { id: 'p1' });
  assert.equal(execute.ok, false);
  assert.ok(!execute.ok && execute.error.code === ERROR_CODES.forbidden);

  const exported = await run('zhiying_output_url', { id: 'p1' });
  assert.equal(exported.ok, false, 'readonly 不含导出能力');

  const deleted = await run('zhiying_project_delete', { id: 'p1' });
  assert.equal(deleted.ok, false);
  assert.ok(!deleted.ok && deleted.error.code === ERROR_CODES.forbidden, '删除必须在确认门之前就被档位挡住');
  assert.ok(!recorder.calls.some(call_ => call_.method === 'DELETE'), '被拒后不得发出任何删除请求');
});

test('#455 导出档：能读能下载，不能改不能执行不能删', async () => {
  const { run } = session('tok-export', { tier: 'export' });

  assert.equal((await run('zhiying_project_list')).ok, true, 'export 必须能读');
  assert.equal((await run('zhiying_output_url', { id: 'p1' })).ok, true, 'export 必须能取成片地址');

  for (const [name, args] of [
    ['zhiying_project_rename', { id: 'p1', name: 'x' }],
    ['zhiying_render_start', { id: 'p1' }],
    ['zhiying_project_delete', { id: 'p1' }],
  ] as const) {
    const result = await run(name, args);
    assert.equal(result.ok, false, `${name} 对 export 档应被拒`);
    assert.ok(!result.ok && result.error.code === ERROR_CODES.forbidden, name);
  }
});

test('#455 读写档（默认）：能改能执行，但不能删', async () => {
  const { run } = session('tok-rw', { tier: 'readwrite' });

  assert.equal((await run('zhiying_project_list')).ok, true);
  assert.equal((await run('zhiying_project_rename', { id: 'p1', name: 'x' })).ok, true, '读写必须能改');
  assert.equal((await run('zhiying_render_start', { id: 'p1' })).ok, true, '读写必须能执行任务');
  assert.equal((await run('zhiying_output_url', { id: 'p1' })).ok, true, '读写含导出');

  const deleted = await run('zhiying_project_delete', { id: 'p1' });
  assert.equal(deleted.ok, false, '默认档绝不能删');
  assert.ok(!deleted.ok && deleted.error.code === ERROR_CODES.forbidden);
});

test('#455 破坏性档：能进确认门（拿到令牌而非被档位拦下）', async () => {
  const { run } = session('tok-destr', { tier: 'destructive' });

  const refused = await run('zhiying_project_delete', { id: 'p1' });
  assert.equal(refused.ok, false);
  assert.ok(!refused.ok);
  assert.equal(refused.error.code, ERROR_CODES.confirmationRequired, '档位通过后才轮到 #368 确认门');
  assert.equal(refused.error.details?.confirmationToken, undefined);
});

test('#455 跨项目越权：项目受限令牌不能碰别的项目', async () => {
  const { run, recorder } = session('tok-scoped', { tier: 'destructive', projects: ['project-a'] });

  // 允许的项目：走到确认门
  const allowed = await run('zhiying_project_get', { id: 'project-a' });
  assert.equal(allowed.ok, true, '本项目必须可读');

  const other = await run('zhiying_project_delete', { id: 'project-b' });
  assert.equal(other.ok, false);
  assert.ok(!other.ok && other.error.code === ERROR_CODES.forbidden);
  assert.match(other.error.message, /跨资源越权/);
  assert.match(other.error.message, /project-a/, '要说明令牌被限制在哪些项目');
  assert.ok(!recorder.calls.some(call_ => call_.method === 'DELETE'), '越权不得执行');

  // 非项目级路由不受项目限制影响
  assert.equal((await run('zhiying_task_list')).ok, true, '全局路由不受项目范围限制');
});

test('#455 撤销后 callTool 立即拒绝，且错误里不含令牌值', async () => {
  const token = 'tok-about-to-be-revoked';
  const { run, registry } = session(token, { tier: 'destructive' });

  assert.equal((await run('zhiying_project_list')).ok, true, '撤销前可用');

  const record = registry.list()[0]!;
  assert.equal(registry.revoke(record.id), true);

  const after = await run('zhiying_project_list');
  assert.equal(after.ok, false, '撤销后下一次调用必须拒绝');
  assert.ok(!after.ok && after.error.code === ERROR_CODES.unauthorized);
  assert.ok(!after.ok && after.error.details?.reason === 'revoked');

  // 审计脱敏：任何错误文本里都不得出现令牌本身
  const text = JSON.stringify(after);
  assert.ok(!text.includes(token), `错误载荷泄露了令牌：${text}`);
  assert.ok(!text.includes('mcp_'), '错误载荷不得出现令牌前缀');
});

test('#455 拒绝消息不泄露令牌与注册表内容', async () => {
  const token = 'tok-super-secret-value';
  const { run } = session(token, { tier: 'readonly' });
  const denied = await run('zhiying_project_delete', { id: 'p1' });
  assert.equal(denied.ok, false);
  assert.ok(!denied.ok);
  const text = `${denied.error.message}${JSON.stringify(denied.error.details ?? {})}`;
  assert.ok(!text.includes(token), '权限拒绝消息不得包含令牌');
  assert.ok(!text.includes('sha256'), '权限拒绝消息不得包含哈希');
  assert.ok(!text.includes('tk_'), '权限拒绝消息不得包含注册表记录 id');
});
