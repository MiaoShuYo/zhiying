/**
 * #341 参数推荐与执行前校验——纯逻辑单测（不碰 DB、不发网络）。
 * 覆盖：元数据三态计价、可解释方案与被拒理由、预算不突破、降级、
 * override 记录不静默替换、校验错误码、unknown 不折 0。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  listModelMetadata,
  recommendPlan,
  validateParams,
  ParamInputError,
  PARAM_CONTENT_TYPES,
} from '../src/lib/param-planner';
import type { LlmConfig } from '../src/lib/llm/types';

/** 夹具：本机 provider（含一个缺能力模型）+ 在线 provider（有单价条目 + 一个无条目模型）。 */
function fixtureConfig(): LlmConfig {
  return {
    providers: [
      {
        id: 'ollama-local',
        type: 'ollama',
        baseUrl: 'http://127.0.0.1:11434',
        defaultModel: 'qwen3:4b',
        numCtx: 4096,
        models: [
          { model: 'qwen3:4b', capabilities: ['structured-output', 'streaming', 'usage'] },
          { model: 'plain', capabilities: ['streaming'] },
        ],
      },
      {
        id: 'mimo',
        type: 'openai-compatible',
        baseUrl: 'https://api.example.com',
        defaultModel: 'mimo-v2.5',
        models: [
          { model: 'mimo-v2.5', capabilities: ['structured-output', 'usage'] },
          { model: 'mystery-model', capabilities: ['structured-output'] },
        ],
      },
    ],
    defaultProviderId: 'ollama-local',
    defaultModel: 'qwen3:4b',
    warnings: [],
  };
}

// ────────────────────────────── 元数据 ──────────────────────────────

test('元数据：本机 estimated 0、单价表推算、unknown 严格 null（#347 三态同口径）', () => {
  const models = listModelMetadata(fixtureConfig());
  assert.equal(models.length, 4);

  const local = models.find(m => m.model === 'qwen3:4b')!;
  assert.equal(local.pricing.basis, 'estimated');
  assert.equal(local.pricing.inputUsdPerM, 0);
  assert.equal(local.pricing.outputUsdPerM, 0);
  assert.match(local.pricing.note, /本机推理/);
  assert.equal(local.contextLength, 4096);
  assert.equal(local.isDefault, true);
  assert.equal(local.isLocal, true);

  const priced = models.find(m => m.model === 'mimo-v2.5')!;
  assert.equal(priced.pricing.basis, 'estimated');
  assert.equal(priced.pricing.inputUsdPerM, 0.1);
  assert.equal(priced.pricing.outputUsdPerM, 0.2);
  assert.equal(priced.contextLength, null); // 未声明不编造
  assert.equal(priced.isDefault, false);

  const unknown = models.find(m => m.model === 'mystery-model')!;
  assert.equal(unknown.pricing.basis, 'unknown');
  assert.equal(unknown.pricing.inputUsdPerM, null);
  assert.equal(unknown.pricing.outputUsdPerM, null);
  assert.match(unknown.pricing.note, /无.*条目/);
});

// ────────────────────────────── 推荐 ──────────────────────────────

test('推荐：内容类型硬性能力拦截，缺 structured-output 的候选带被拒理由落选', () => {
  const plan = recommendPlan({ contentType: 'code' }, fixtureConfig(), null);
  assert.ok(plan.selected, '应有选定方案');
  assert.equal(plan.selected!.model, 'qwen3:4b');
  assert.equal(plan.selected!.params.temperature, 0.2);
  assert.ok(plan.selected!.rationale.length > 0, '选定方案必须带依据');

  const plain = plan.candidates.find(c => c.model === 'plain')!;
  assert.equal(plain.status, 'rejected');
  assert.ok(plain.reasons.some(r => r.code === 'capability_mismatch'));
  assert.equal(plan.priceTableVersion, 'v1-2026-12-23');
  assert.equal(plan.contentTypeLabel, '代码');
});

test('推荐：预算剩余额度为 0 时付费候选全部 budget_exceeded，本机候选仍可选', () => {
  const budget = { limitUsd: 1, remainingUsd: 0, currency: 'USD' };
  const plan = recommendPlan({ contentType: 'general' }, fixtureConfig(), budget);
  const paid = plan.candidates.find(c => c.model === 'mimo-v2.5')!;
  assert.equal(paid.status, 'rejected');
  assert.ok(paid.reasons.some(r => r.code === 'budget_exceeded'));
  assert.ok(plan.selected, '本机 0 成本候选仍应通过');
  assert.equal(plan.selected!.providerId, 'ollama-local');
  // unknown 计价不判预算，但必须进 warnings 明示（不折 0、不静默）。
  assert.ok(plan.warnings.some(w => w.code === 'cost_unknown' && w.message.includes('mystery-model')));
});

test('推荐：约束 provider 限定 → 其余候选 provider_excluded，首选不可用触发降级记录', () => {
  const plan = recommendPlan({ contentType: 'general', constraints: { providerId: 'mimo' } }, fixtureConfig(), null);
  assert.equal(plan.selected!.providerId, 'mimo');
  assert.equal(plan.fallback.applied, true);
  assert.deepEqual(plan.fallback.from, { providerId: 'ollama-local', model: 'qwen3:4b' });
  assert.match(plan.fallback.reason!, /provider/);
  const local = plan.candidates.find(c => c.providerId === 'ollama-local')!;
  assert.ok(local.reasons.some(r => r.code === 'provider_excluded'));
});

test('推荐：用户覆盖逐条记录 from→to（source=user），不静默替换', () => {
  const plan = recommendPlan(
    { contentType: 'general', overrides: [{ field: 'temperature', value: 1.5 }] },
    fixtureConfig(),
    null,
  );
  assert.equal(plan.selected!.params.temperature, 1.5);
  assert.deepEqual(plan.overrides, [{ field: 'temperature', from: 0.7, to: 1.5, source: 'user' }]);
});

test('推荐：非法覆盖值报 invalid_override；全落选且带覆盖时如实报错而非丢弃', () => {
  assert.throws(
    () => recommendPlan({ contentType: 'general', overrides: [{ field: 'temperature', value: 3 }] }, fixtureConfig(), null),
    (error: unknown) => error instanceof ParamInputError && error.code === 'invalid_override',
  );
  assert.throws(
    () => recommendPlan(
      { contentType: 'general', constraints: { providerId: 'nope' }, overrides: [{ field: 'numCtx', value: 8192 }] },
      fixtureConfig(),
      null,
    ),
    (error: unknown) => error instanceof ParamInputError && error.code === 'invalid_override',
  );
  // 无覆盖时全落选 → 200 方案（selected=null，理由齐全），由校验器负责阻断。
  const plan = recommendPlan({ contentType: 'general', constraints: { providerId: 'nope' } }, fixtureConfig(), null);
  assert.equal(plan.selected, null);
  assert.ok(plan.candidates.every(c => c.status === 'rejected' && c.reasons.length > 0));
});

test('推荐：contentType 非法 → invalid_content_type', () => {
  assert.throws(
    () => recommendPlan({ contentType: 'nope' as never }, fixtureConfig(), null),
    (error: unknown) => error instanceof ParamInputError && error.code === 'invalid_content_type',
  );
  assert.equal(PARAM_CONTENT_TYPES.length, 6);
});

test('推荐：首选模型指定为在线模型且预算允许 → 默认模型仍优先，降级如实记录', () => {
  const budget = { limitUsd: 10, remainingUsd: 5, currency: 'USD' };
  const plan = recommendPlan(
    { contentType: 'general', constraints: { preferredModel: 'mimo:mimo-v2.5' } },
    fixtureConfig(),
    budget,
  );
  // 默认模型（本机）排序第一被选中；首选 mimo-v2.5 未被选中 → fallback 记录。
  assert.equal(plan.selected!.model, 'qwen3:4b');
  assert.equal(plan.fallback.applied, true);
  assert.deepEqual(plan.fallback.from, { providerId: 'mimo', model: 'mimo-v2.5' });
});

// ────────────────────────────── 校验 ──────────────────────────────

test('校验：合法参数通过，本机 estimated 0 如实回传', () => {
  const result = validateParams(
    { model: 'qwen3:4b', params: { temperature: 0.5, maxOutputTokens: 2048, numCtx: 4096 } },
    fixtureConfig(),
    null,
  );
  assert.equal(result.ok, true);
  assert.deepEqual(result.resolved, { providerId: 'ollama-local', model: 'qwen3:4b' });
  assert.equal(result.estimatedCost!.costBasis, 'estimated');
  assert.equal(result.estimatedCost!.costAmount, 0);
  assert.equal(result.errors.length, 0);
});

test('校验：参数越界/非整数 → param_out_of_range（逐字段）', () => {
  const result = validateParams(
    { model: 'qwen3:4b', params: { temperature: 3, maxOutputTokens: 1.5, numCtx: 0 } },
    fixtureConfig(),
    null,
  );
  assert.equal(result.ok, false);
  const fields = result.errors.map(e => e.field).sort();
  assert.deepEqual(fields, ['maxOutputTokens', 'numCtx', 'temperature']);
  assert.ok(result.errors.every(e => e.code === 'param_out_of_range'));
});

test('校验：未声明模型 → model_unavailable 且不发起探测', () => {
  const result = validateParams({ model: 'gpt-nonexistent' }, fixtureConfig(), null);
  assert.equal(result.ok, false);
  assert.equal(result.errors[0]!.code, 'model_unavailable');
  assert.equal(result.resolved, null);
});

test('校验：预估超剩余额度 → budget_exceeded；恰好等于剩余额度不算超（> 语义）', () => {
  const config = fixtureConfig();
  // mimo-v2.5 在 2048/4096 假设下预估 = (2048*0.1 + 4096*0.2)/1e6 = 0.001024
  const over = validateParams(
    { model: 'mimo-v2.5', estimatedTokenIn: 2048, estimatedTokenOut: 4096 },
    config,
    { limitUsd: 1, remainingUsd: 0.001, currency: 'USD' },
  );
  assert.equal(over.ok, false);
  assert.ok(over.errors.some(e => e.code === 'budget_exceeded'));

  const exact = validateParams(
    { model: 'mimo-v2.5', estimatedTokenIn: 2048, estimatedTokenOut: 4096 },
    config,
    { limitUsd: 1, remainingUsd: 0.001024, currency: 'USD' },
  );
  assert.equal(exact.ok, true, '预估恰等于剩余额度 → 放行');
});

test('校验：unknown 计价不判预算、给 warning 明示（不折 0）；缺能力只警告不阻断', () => {
  const result = validateParams(
    { model: 'mystery-model', contentType: 'code', estimatedTokenIn: 2048, estimatedTokenOut: 4096 },
    fixtureConfig(),
    { limitUsd: 1, remainingUsd: 0, currency: 'USD' },
  );
  assert.equal(result.ok, true, 'unknown 不产生 budget_exceeded');
  assert.ok(result.warnings.some(w => w.code === 'cost_unknown'));
  assert.equal(result.estimatedCost!.costAmount, null);
  assert.ok(result.warnings.some(w => w.code === 'capability_missing') === false, 'mystery-model 具备 structured-output');

  const missing = validateParams({ model: 'plain', contentType: 'code' }, fixtureConfig(), null);
  assert.equal(missing.ok, true, '能力缺失是警告不是阻断');
  assert.ok(missing.warnings.some(w => w.code === 'capability_missing'));
});

test('校验：缺 model / 非法 contentType → ParamInputError 400', () => {
  assert.throws(
    () => validateParams({ model: '' } as never, fixtureConfig(), null),
    (error: unknown) => error instanceof ParamInputError && error.code === 'invalid_request',
  );
  assert.throws(
    () => validateParams({ model: 'qwen3:4b', contentType: 'nope' as never }, fixtureConfig(), null),
    (error: unknown) => error instanceof ParamInputError && error.code === 'invalid_content_type',
  );
});
