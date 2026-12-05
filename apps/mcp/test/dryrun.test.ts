/**
 * #370 DryRun：零副作用白名单、计划结构校验、指纹确定性、过期与失效判定。
 *
 * 对应设计稿 §4（指纹/TTL=10 分钟）、§5（白名单结构封死）、§10 测试映射。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DRYRUN_PREVIEW_ENDPOINT,
  DRYRUN_READ_ALLOWLIST,
  DryRunViolation,
  PLAN_CONTRACT_VERSION,
  PLAN_TTL_MS,
  assertReadOnly,
  auditReadOnlyApi,
  canonicalJson,
  checkPlanFresh,
  planFingerprint,
  validatePlanShape,
  type DryRunPlan,
} from '../src/dryrun.js';
import { ApiClient } from '../src/api.js';
import { ERROR_CODES } from '../src/result.js';
import { callTool } from '../src/server.js';
import { createTokenGuard } from '../src/auth.js';
import { ConfirmationGate } from '../src/confirmation.js';
import { context, json, recordingFetch, registryWithToken, type Recorder } from './helpers.js';

// ---------------------------------------------------------------------------
// 白名单：零副作用靠结构封死
// ---------------------------------------------------------------------------

test('#370 TTL 与确认令牌同长（PM 裁决①）', () => {
  assert.equal(PLAN_TTL_MS, 10 * 60_000);
  assert.match(PLAN_CONTRACT_VERSION, /^\d+\.\d+\.\d+$/);
});

test('#370 白名单只放行只读端点与预览端点本身', () => {
  // 允许：全部只读 GET
  for (const entry of DRYRUN_READ_ALLOWLIST) {
    const path = entry.replace(/^GET /, '');
    assert.doesNotThrow(() => assertReadOnly('GET', path), `应放行 ${entry}`);
    assert.doesNotThrow(() => assertReadOnly('GET', `${path}?limit=10`), `带 query 应放行 ${entry}`);
    // 白名单里不该混进写方法
    assert.ok(entry.startsWith('GET '), `白名单混入非 GET：${entry}`);
  }

  // 允许：预览端点本身（唯一的 POST，契约规定其无副作用）
  assert.doesNotThrow(() => assertReadOnly('POST', '/api/plan/dryrun'));

  // 拒绝：一切写操作
  for (const [method, path] of [
    ['POST', '/api/projects'],
    ['PUT', '/api/projects/p1/storyboard'],
    ['PATCH', '/api/projects/p1'],
    ['DELETE', '/api/projects/p1'],
    ['POST', '/api/projects/p1/voice/generate'],
    ['POST', '/api/jobs/j1/cancel'],
  ] as const) {
    assert.throws(
      () => assertReadOnly(method, path),
      (error: unknown) => error instanceof DryRunViolation && /只允许只读请求/.test((error as Error).message),
      `必须拒绝 ${method} ${path}`,
    );
  }

  // 拒绝：不在白名单的读（即使它是 GET，也可能触发重活或越权）
  for (const path of ['/api/projects/p1/source/replace', '/api/settings/mimo-tts', '/api/backups/restore']) {
    assert.throws(
      () => assertReadOnly('GET', path),
      (error: unknown) => error instanceof DryRunViolation && /不在 DryRun 只读白名单/.test((error as Error).message),
      `必须拒绝未登记的 GET ${path}`,
    );
  }
});

test('#370 auditReadOnlyApi 把写请求挡在发出之前', async () => {
  const recorder = recordingFetch(() => json({ ok: true }));
  const audited = auditReadOnlyApi(new ApiClient('http://127.0.0.1:3000', 5_000, 't', recorder.fetchImpl));

  // 只读放行，且确实发出
  const read = await audited.request('GET', '/api/tasks');
  assert.equal(read.ok, true);
  assert.equal(recorder.calls.length, 1);

  // 写请求在发出前就抛，上游一次都收不到
  for (const [method, path] of [['POST', '/api/projects'], ['DELETE', '/api/projects/p1']] as const) {
    await assert.rejects(
      () => audited.request(method, path),
      (error: unknown) => error instanceof DryRunViolation,
      `${method} ${path} 必须在发出前被拒绝`,
    );
  }
  assert.equal(recorder.calls.length, 1, '被拒绝的写请求不得到达上游');

  // url() 等只读方法照常可用
  assert.match(audited.url('/api/tasks'), /\/api\/tasks$/);
});

// ---------------------------------------------------------------------------
// 计划结构校验
// ---------------------------------------------------------------------------

function samplePlan(overrides: Partial<DryRunPlan> = {}): DryRunPlan {
  return {
    planContractVersion: PLAN_CONTRACT_VERSION,
    fingerprint: `sha256:${'a'.repeat(64)}`,
    issuedAt: '2026-12-05T18:00:00.000Z',
    expiresAt: '2026-12-05T18:10:00.000Z',
    workflow: { kind: 'auto-video', version: '1' },
    inputs: { topic: '量子计算' },
    stateDigest: `sha256:${'b'.repeat(64)}`,
    steps: [
      {
        index: 1, id: 'source', title: '资料准备', dependsOn: [],
        action: { method: 'POST', path: '/api/projects', params: { styleId: 'minimal-tech' } },
        creates: [{ type: 'project' }], modifies: [], reuses: [], external: [],
        estimate: { kind: 'time', ms: 1000, basis: '历史中位数' },
        risk: 'low', unknown: [], capability: 'write',
      },
      {
        index: 2, id: 'storyboard', title: '分镜生成', dependsOn: ['source'],
        action: { method: 'POST', path: '/api/projects/p1/source', params: {} },
        creates: [], modifies: [{ type: 'storyboard' }], reuses: [], external: [{ kind: 'local-model', target: 'ollama/qwen3:4b', charged: false }],
        estimate: { kind: 'unknown', reason: '首次运行，无历史样本' },
        risk: 'medium', unknown: ['对齐模型是否缓存未探测'], capability: 'execute',
      },
    ],
    diagnostics: {
      errors: [], warnings: [],
      missing: { models: [], files: [], permissions: [] },
      conflicts: [], cycles: [],
    },
    sideEffectFree: true,
    maxCapability: 'execute',
    ...overrides,
  };
}

test('#370 计划结构校验：合法计划通过，字段问题一次报全', () => {
  const valid = validatePlanShape(samplePlan());
  assert.equal(valid.valid, true, `合法计划不应报错：${valid.errors.join(' | ')}`);

  assert.equal(validatePlanShape(null).valid, false);
  assert.equal(validatePlanShape([]).valid, false);

  const missingTop = validatePlanShape({ planContractVersion: PLAN_CONTRACT_VERSION });
  assert.equal(missingTop.valid, false);
  assert.ok(missingTop.errors.length >= 8, `缺顶层字段应一次报出多项，实际 ${missingTop.errors.length}`);

  const bad = validatePlanShape(samplePlan({
    fingerprint: 'nope' as string,
    sideEffectFree: false as boolean,
    steps: [
      { ...samplePlan().steps[0]!, index: 5 } as never,
      { ...samplePlan().steps[1]!, dependsOn: ['ghost'] } as never,
      { ...samplePlan().steps[0]!, id: 'source', estimate: { kind: 'time' } as never } as never,
    ],
  }));
  assert.equal(bad.valid, false);
  const text = bad.errors.join(' | ');
  assert.match(text, /fingerprint 格式/);
  assert.match(text, /sideEffectFree 必须为 true/);
  assert.match(text, /index 应为 1/);
  assert.match(text, /依赖了不存在的步骤 ghost/);
  assert.match(text, /estimate\.kind=time 时必须给出 ms 与 basis/);
});

test('#370 依赖指向不存在的步骤或自环必须被拒', () => {
  const selfRef = samplePlan({
    steps: [{ ...samplePlan().steps[0]!, dependsOn: ['source'] } as never],
  });
  const result = validatePlanShape(selfRef);
  assert.equal(result.valid, false);
  assert.match(result.errors.join(' | '), /依赖了自己/);
});

// ---------------------------------------------------------------------------
// 指纹：确定性 + 只纳入影响执行的字段
// ---------------------------------------------------------------------------

test('#370 指纹确定性：键顺序无关，执行语义变化即改变指纹', () => {
  const plan = samplePlan();
  const base = planFingerprint(plan);

  // 键顺序打乱不影响（手工换序，不重复键）
  const reordered = JSON.parse(JSON.stringify({
    steps: plan.steps,
    stateDigest: plan.stateDigest,
    diagnostics: plan.diagnostics,
    inputs: plan.inputs,
    workflow: plan.workflow,
    maxCapability: plan.maxCapability,
    sideEffectFree: plan.sideEffectFree,
    expiresAt: plan.expiresAt,
    issuedAt: plan.issuedAt,
    fingerprint: plan.fingerprint,
    planContractVersion: plan.planContractVersion,
  })) as DryRunPlan;
  assert.equal(planFingerprint(reordered), base, '键顺序不得影响指纹');

  // 纯展示字段变化不影响（issuedAt/expiresAt/title/unknown/diagnostics）
  const displayOnly = samplePlan({
    issuedAt: '2027-01-01T00:00:00.000Z',
    expiresAt: '2027-01-01T00:10:00.000Z',
    steps: plan.steps.map(step => ({ ...step, title: '改个标题', unknown: ['新增未知项'] })) as never,
    diagnostics: { ...plan.diagnostics, warnings: [{ code: 'x', message: '新警告' }] },
  });
  assert.equal(planFingerprint(displayOnly), base, '展示性字段不得改变指纹');

  // 执行语义变化必须改变指纹
  const changedAction = samplePlan({
    steps: plan.steps.map((step, index) => (index === 0 ? { ...step, action: { ...step.action, params: { styleId: 'academic' } } } : step)) as never,
  });
  assert.notEqual(planFingerprint(changedAction), base, '改 action 参数必须换指纹');

  const changedState = samplePlan({ stateDigest: `sha256:${'c'.repeat(64)}` });
  assert.notEqual(planFingerprint(changedState), base, '状态摘要变化必须换指纹');

  const changedEstimate = samplePlan({
    steps: plan.steps.map((step, index) => (index === 1 ? { ...step, estimate: { kind: 'time', ms: 99, basis: '新样本' } } : step)) as never,
  });
  assert.notEqual(planFingerprint(changedEstimate), base, '估算变化必须换指纹');

  assert.match(base, /^sha256:[0-9a-f]{64}$/);
  assert.match(canonicalJson({ b: 1, a: { d: 2, c: 3 } }), /^\{"a":\{"c":3,"d":2\},"b":1\}$/);
});

// ---------------------------------------------------------------------------
// 过期 / 失效 / 阻断错误
// ---------------------------------------------------------------------------

test('#370 过期、指纹不符、存在阻断错误都拒绝执行', () => {
  const plan = samplePlan();
  // 预览返回的指纹应当等于按同一算法重算的值——先对齐再测判定逻辑。
  plan.fingerprint = planFingerprint(plan);
  const now = Date.parse('2026-12-05T18:05:00.000Z');
  const fingerprint = planFingerprint(plan);

  assert.equal(checkPlanFresh(plan, fingerprint, now).ok, true, '新鲜计划应可执行');
  assert.equal(checkPlanFresh(plan, fingerprint, Date.parse('2026-12-05T18:10:00.000Z')).ok, false, '到期即过期');

  const expired = checkPlanFresh(plan, fingerprint, Date.parse('2026-12-05T18:11:00.000Z'));
  assert.equal(expired.ok, false);
  assert.ok(!expired.ok && expired.reason === 'plan_expired');
  assert.match(expired.message, /重新预览/);

  const stale = checkPlanFresh(plan, `sha256:${'f'.repeat(64)}`, now);
  assert.equal(stale.ok, false);
  assert.ok(!stale.ok && stale.reason === 'plan_stale');
  assert.match(stale.message, /参数或状态已变化/);

  const withErrors = checkPlanFresh(
    samplePlan({ diagnostics: { ...plan.diagnostics, errors: [{ code: 'missing_model', message: '未检测到本地模型' }] } }),
    fingerprint,
    now,
  );
  assert.equal(withErrors.ok, false);
  assert.ok(!withErrors.ok && withErrors.reason === 'plan_has_errors');
  assert.match(withErrors.message, /未检测到本地模型/);
});

// ---------------------------------------------------------------------------
// 工具层
// ---------------------------------------------------------------------------

test('#370 zhiying_dryrun_plan 只读档可调，且要求 workflow/inputs', async () => {
  const guard = createTokenGuard('t');
  // 计划引擎返回的指纹必须等于按同一算法重算的值，否则工具会如实报不一致。
  const plan = samplePlan();
  plan.fingerprint = planFingerprint(plan);
  const recorder = recordingFetch(() => json(plan));
  const ctx = context(recorder, 't');

  const missing = await callTool(ctx, guard, 't', 'zhiying_dryrun_plan', {});
  assert.equal(missing.ok, false);
  assert.ok(!missing.ok && missing.error.code === ERROR_CODES.invalidArguments);

  const okResult = await callTool(ctx, guard, 't', 'zhiying_dryrun_plan', { workflow: 'auto-video', inputs: { topic: 'x' } });
  assert.equal(okResult.ok, true, JSON.stringify(okResult));
  assert.ok(okResult.ok);
  const previewed = okResult.data as { verified?: boolean; fingerprint?: string; planContractVersion?: string };
  // 自检信号不进返回体：指纹不一致时工具直接报错，能拿到响应即自校验通过（#370 QA 缺陷修复）。
  assert.equal(previewed.verified, undefined, 'verified 不得泄漏进计划回传契约');
  assert.equal(previewed.fingerprint, plan.fingerprint);
  assert.equal(previewed.planContractVersion, PLAN_CONTRACT_VERSION);
  assert.equal(recorder.calls[0]!.method, 'POST');
  assert.equal(recorder.calls[0]!.url.includes('/api/plan/dryrun'), true);
});

test('#370 指纹算法两侧不一致时明确报错，不静默通过', async () => {
  const guard = createTokenGuard('t');
  const mismatched = samplePlan({ fingerprint: `sha256:${'0'.repeat(64)}` });
  const recorder = recordingFetch(() => json(mismatched));
  const ctx = context(recorder, 't');

  const result = await callTool(ctx, guard, 't', 'zhiying_dryrun_plan', { workflow: 'auto-video', inputs: {} });
  assert.equal(result.ok, false);
  assert.ok(!result.ok && result.error.code === ERROR_CODES.httpError);
  assert.match(result.error.message, /指纹与本地重算结果不一致/);
  assert.ok((result.error.details as { recomputed?: string }).recomputed?.startsWith('sha256:'));
});

test('#370 计划引擎返回坏结构时明确报错', async () => {
  const guard = createTokenGuard('t');
  const recorder = recordingFetch(() => json({ hello: 'world' }));
  const ctx = context(recorder, 't');

  const result = await callTool(ctx, guard, 't', 'zhiying_dryrun_plan', { workflow: 'auto-video', inputs: {} });
  assert.equal(result.ok, false);
  assert.ok(!result.ok && /不符合契约/.test(result.error.message));
  assert.ok(Array.isArray((result.error.details as { errors?: string[] }).errors));
});

// ---------------------------------------------------------------------------
// 工具层：zhiying_dryrun_execute（#368 两步确认 + 服务端 409 语义透传）
// ---------------------------------------------------------------------------

/** execute 是敏感工具（capabilityOf → delete 档），需要 destructive 令牌。 */
function executeSession(recorder: Recorder, gate?: ConfirmationGate) {
  const guard = createTokenGuard('t');
  const ctx = context(recorder, 't', 5_000, gate, registryWithToken('t', { tier: 'destructive' }));
  const plan = samplePlan();
  plan.fingerprint = planFingerprint(plan);
  const run = (args: Record<string, unknown>) => callTool(ctx, guard, 't', 'zhiying_dryrun_execute', args);
  return { run, plan, args: { plan } as Record<string, unknown> };
}

test('#370 execute 两步确认：首次签发令牌，同一令牌只执行一次（重复确认被拒）', async () => {
  const recorder = recordingFetch(() => json({ ok: true, fingerprint: 'sha256:x', kind: 'auto-video', execution: { projectId: 'p1' } }, 202));
  const { run, args } = executeSession(recorder);

  // 首次：无 confirm → confirmationRequired + 令牌，不发起任何请求
  const first = await run(args);
  assert.equal(first.ok, false);
  assert.ok(!first.ok && first.error.code === ERROR_CODES.confirmationRequired);
  const token = (first.error.details as { confirmationToken?: string }).confirmationToken;
  assert.ok(token, '首次调用必须签发 confirmationToken');
  assert.equal(recorder.calls.length, 0, '未确认不得发起执行请求');

  // 同一份 args（含 plan/fingerprint）带令牌回传 → 恰好一次上游执行
  const second = await run({ ...args, confirm: token });
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(recorder.calls.length, 1, '确认后恰好执行一次');
  assert.equal(recorder.calls[0]!.url.includes('/api/plan/dryrun/execute'), true);
  assert.equal(JSON.parse(recorder.calls[0]!.body ?? '{}').plan?.fingerprint, (args.plan as { fingerprint: string }).fingerprint, '回传的 plan 必须原样携带 fingerprint');

  // 同一令牌重放 → replayed 拒绝，且不再触达上游（#368 jti 单次消费）
  const third = await run({ ...args, confirm: token });
  assert.equal(third.ok, false);
  assert.ok(!third.ok && third.error.code === ERROR_CODES.confirmationRequired);
  assert.equal((third.error.details as { reason?: string }).reason, 'replayed');
  assert.equal(recorder.calls.length, 1, '重放不得再次执行');
});

test('#370 execute 预览后修改：服务端重算指纹失配 → plan_stale 原样透传并要求重预览', async () => {
  // 执行入口在服务端重算（设计稿 §8：MCP 不自己算计划），失配时上游回 409 plan_stale。
  const recorder = recordingFetch(() => json(
    { error: '计划指纹与当前输入/环境不一致（参数或状态已变化），请重新预览后再执行', code: 'plan_stale' },
    409,
  ));
  const { run, args } = executeSession(recorder);

  const first = await run(args);
  assert.ok(!first.ok && first.error.code === ERROR_CODES.confirmationRequired);
  const token = (first.error.details as { confirmationToken?: string }).confirmationToken!;
  assert.ok(token);

  const second = await run({ ...args, confirm: token });
  assert.equal(second.ok, false, '指纹失配必须拒绝执行');
  assert.ok(!second.ok && second.error.code === ERROR_CODES.httpError);
  assert.equal((second.error.details as { serverCode?: string }).serverCode, 'plan_stale', 'plan_stale 语义必须透传给客户端');
  assert.equal((second.error.details as { status?: number }).status, 409);
  assert.match(second.error.message, /重新预览/);
  assert.equal(recorder.calls.length, 1, '只允许转发执行这一次请求');
});

test('#370 execute 确认令牌过期：超 TTL 后原样回传被拒，不触达上游', async () => {
  const recorder = recordingFetch(() => json({ ok: true }, 202));
  let now = Date.now();
  const gate = new ConfirmationGate('t', { clock: () => now, ttlMs: 60_000 });
  const { run, args } = executeSession(recorder, gate);

  const first = await run(args);
  assert.ok(!first.ok && first.error.code === ERROR_CODES.confirmationRequired);
  const token = (first.error.details as { confirmationToken?: string }).confirmationToken!;
  assert.ok(token);

  now += 61_000; // 超过令牌 TTL（60s）
  const second = await run({ ...args, confirm: token });
  assert.equal(second.ok, false, '过期令牌不得执行');
  assert.ok(!second.ok && second.error.code === ERROR_CODES.confirmationRequired);
  assert.equal((second.error.details as { reason?: string }).reason, 'expired');
  assert.equal(recorder.calls.length, 0, '过期令牌不得触达上游');
});
