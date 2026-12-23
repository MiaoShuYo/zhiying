/**
 * #347 成本与预算（前端）纯逻辑单测。
 *
 * 验收红线对应关系：
 * - 「未知显示『未知』而非 0」→ formatCostCell / formatStageUnknown / formatStageAmount；
 * - 「三态拆分、unknown 不进合计」→ knownSpend / aggregateStages 对账；
 * - 「超限提示 + 仅 confirm 出确认按钮」→ budgetNotice / canConfirmContinue；
 * - 「按阶段筛选」→ filterByStage / stageOptions。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MOCK_CALLS,
  MOCK_SUMMARY,
  aggregateStages,
  budgetNotice,
  budgetRatio,
  canConfirmContinue,
  filterByStage,
  formatCostCell,
  formatStageAmount,
  formatStageUnknown,
  formatUsd,
  isOverLimit,
  knownSpend,
  stageLabel,
  stageOptions,
  validateBudgetLimit,
  validateStrategy,
  type BudgetState,
  type CostCallRow,
} from '../src/lib/cost-budget';

const row = (patch: Partial<CostCallRow>): CostCallRow => ({
  id: 'x',
  at: '2026-12-23T00:00:00.000Z',
  stage: 'voice',
  provider: 'p',
  model: 'm',
  tokenIn: null,
  tokenOut: null,
  durationMs: null,
  costState: 'unknown',
  costUsd: null,
  ...patch,
});

test('#347 三态金额渲染：未知只显示「未知」，任何路径都不落 0', () => {
  assert.equal(formatCostCell('unknown', null), '未知');
  assert.equal(formatCostCell('unknown', 0), '未知', '状态优先：即便脏数据带了 0 也渲染「未知」');
  assert.equal(formatCostCell('actual', null), '未知', '缺金额同样不落 0');
  assert.equal(formatCostCell('actual', 1.5), '$1.50');
  assert.equal(formatCostCell('estimated', 0.25), '$0.25（估算）');

  assert.equal(formatStageUnknown(0), '—', '汇总未知列没有裸 0');
  assert.equal(formatStageUnknown(2), '未知（2 笔）');
  assert.equal(formatStageAmount(0), '—', '汇总金额列没有 $0.00');
  assert.equal(formatStageAmount(4.6), '$4.60');
  assert.equal(formatUsd(4.6), '$4.60');
});

test('#347 三态合计：unknown 不进金额，汇总与明细逐笔对账一致', () => {
  // 对账：mock 汇总必须能由 mock 明细聚合复现（QA 拿两张表互查不穿帮）。
  assert.deepEqual(aggregateStages(MOCK_CALLS.calls), MOCK_SUMMARY.stages);
  assert.equal(knownSpend(MOCK_SUMMARY), 5.2);
  assert.equal(MOCK_SUMMARY.actual, 4.6);
  assert.equal(MOCK_SUMMARY.estimated, 0.6);
  assert.equal(MOCK_SUMMARY.unknownCount, 2);

  // voice 阶段：只有未知、已知为 0——正是「未知列不落 0」的验收样本。
  const voice = MOCK_SUMMARY.stages.find(item => item.stage === 'voice')!;
  assert.equal(voice.actual, 0);
  assert.equal(voice.estimated, 0);
  assert.equal(voice.unknownCount, 2);

  // 未知笔数只计数不计钱；状态与金额不一致时按未知处理（宁可少算不虚报 0）。
  const mixed = aggregateStages([
    row({ id: 'a', costState: 'unknown', costUsd: null }),
    row({ id: 'b', costState: 'actual', costUsd: null }),
    row({ id: 'c', costState: 'estimated', costUsd: 0.5 }),
  ]);
  assert.equal(mixed[0]!.unknownCount, 2, 'null 金额一律归未知');
  assert.equal(mixed[0]!.actual, 0);
  assert.equal(mixed[0]!.estimated, 0.5);
});

test('#347 预算判定与进度：只按已知金额，未设预算不算超', () => {
  assert.equal(isOverLimit(MOCK_SUMMARY), true, '5.20 > 5.00 超限');
  assert.equal(budgetRatio(MOCK_SUMMARY), 1, '比例钳制在 1（超限由文案表达，条不溢出）');

  const noBudget: BudgetState = { limit: null, currency: 'USD', strategy: null };
  const withoutBudget = { ...MOCK_SUMMARY, budget: noBudget };
  assert.equal(budgetRatio(withoutBudget), null, '未设预算不渲染预算进度');
  assert.equal(isOverLimit(withoutBudget), false);

  // unknown 只有笔数不参与判定：99 笔未知也不改变「未超限」结论。
  const unknownHeavy = { ...MOCK_SUMMARY, actual: 4, estimated: 0, unknownCount: 99 };
  assert.equal(isOverLimit(unknownHeavy), false, '4.00 < 5.00，未知笔数不影响超限');

  // 临界值：恰好等于预算不算超限（> 才算）。
  const exactlyAt = { ...MOCK_SUMMARY, actual: 4.4, estimated: 0.6, unknownCount: 0 };
  assert.equal(isOverLimit(exactlyAt), false, '恰好 5.00 不算超限');

  // 输入校验：留空=清除；其余必须 >0 的有限数。
  assert.deepEqual(validateBudgetLimit(''), { ok: true, value: null });
  assert.equal(validateBudgetLimit('5.5').ok, true);
  assert.deepEqual(validateBudgetLimit(' 5.5 '), { ok: true, value: 5.5 });
  for (const bad of ['0', '-1', 'abc', '1e12']) {
    assert.equal(validateBudgetLimit(bad).ok, false, `应拒绝：${bad}`);
  }
  assert.equal(validateStrategy('stop').ok, true);
  assert.equal(validateStrategy('confirm').ok, true);
  assert.equal(validateStrategy('hold').ok, false);
});

test('#347 超限提示与确认按钮：仅 confirm 策略出按钮', () => {
  const confirm: BudgetState = { limit: 5, currency: 'USD', strategy: 'confirm' };
  const stop: BudgetState = { limit: 5, currency: 'USD', strategy: 'stop' };
  const none: BudgetState = { limit: null, currency: 'USD', strategy: null };

  assert.match(budgetNotice(confirm, true) ?? '', /confirm 策略/);
  assert.match(budgetNotice(stop, true) ?? '', /stop 策略/);
  assert.match(budgetNotice(stop, true) ?? '', /拦截/);
  assert.equal(budgetNotice(confirm, false), null, '未超限不出横幅');
  assert.equal(budgetNotice(none, true), null, '未设预算不出横幅');

  assert.equal(canConfirmContinue(confirm, true), true);
  assert.equal(canConfirmContinue(stop, true), false, 'stop 只拦截，无确认按钮');
  assert.equal(canConfirmContinue(confirm, false), false, '未超限不给按钮');
});

test('#347 阶段筛选与标签', () => {
  assert.equal(filterByStage(MOCK_CALLS.calls, 'all').length, 6);
  assert.equal(filterByStage(MOCK_CALLS.calls, 'voice').length, 2);
  assert.equal(filterByStage(MOCK_CALLS.calls, 'nope').length, 0);
  assert.notEqual(filterByStage(MOCK_CALLS.calls, 'all'), filterByStage(MOCK_CALLS.calls, 'all'), '每次返回新数组，防共享引用被就地改');

  assert.deepEqual(stageOptions(MOCK_SUMMARY, []), ['storyboard', 'voice', 'source', 'render']);
  assert.equal(stageLabel('voice'), '语音');
  assert.equal(stageLabel('custom-stage'), 'custom-stage', '未知阶段原样透出，不吞');
});
