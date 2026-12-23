/**
 * #347 成本与预算（前端）纯逻辑单测 —— 对齐 doc/V1.9.5_347_contract.md 与 19:37 三裁决。
 *
 * 验收红线对应：
 * - 裁决③ unknown 严格 null、只显示「未知」绝不 0 → formatCostCell / formatStageUnknown；
 * - 裁决② 本机 estimated=0 有据 0 必须能显示 → formatStageAmount（估算列 $0.00）；
 * - 裁决① confirm=10 分钟续行窗口 → grantWindowText；
 * - C10 临界 ≥ 语义 → isOverLimit（spent == limit 即超限）；
 * - 「按阶段筛选」「汇总与明细对账」→ filterByStage / aggregateStages。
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
  grantWindowText,
  isOverLimit,
  knownCallsOf,
  knownSpend,
  stageLabel,
  stageOptions,
  validateBudgetLimit,
  type BudgetView,
  type CostCallRow,
} from '../src/lib/cost-budget';

const row = (patch: Partial<CostCallRow>): CostCallRow => ({
  id: 'x',
  projectId: 'p',
  stage: 'voice',
  provider: 'p',
  model: 'm',
  tokenIn: null,
  tokenOut: null,
  durationMs: null,
  costAmount: null,
  costBasis: 'unknown',
  costNote: '',
  outcome: 'ok',
  attempt: 1,
  createdAt: '2026-12-23T00:00:00.000Z',
  ...patch,
});

test('#347 三态金额渲染：unknown 只显示「未知」，本机估算如实显示 $0.00（裁决②③）', () => {
  // ③ unknown → 「未知」，任何路径不落 0
  assert.equal(formatCostCell('unknown', null), '未知');
  assert.equal(formatCostCell('unknown', 0), '未知', '状态优先：即便脏数据带了 0 也渲染「未知」');
  assert.equal(formatCostCell('actual', null), '未知', '缺金额同样不落 0');
  assert.equal(formatStageUnknown(0), '—', '汇总未知列没有裸 0');
  assert.equal(formatStageUnknown(2), '未知（2 笔）');

  // ② 有据 0：本机推理 estimated=0 必须能显示为 $0.00（不是 —、不是 未知）
  assert.equal(formatCostCell('estimated', 0), '$0.00（估算）', '本机估算 0 是有据数据，必须显示');
  assert.equal(formatCostCell('actual', 1.5), '$1.50');
  assert.equal(formatCostCell('estimated', 0.25), '$0.25（估算）');

  // 汇总金额列：有已知行时估算如实显示（含 0）；全未知阶段两列都 —
  assert.equal(formatStageAmount(0, 'estimated', 1), '$0.00', '有已知行的估算 0 如实显示');
  assert.equal(formatStageAmount(0.6, 'estimated', 2), '$0.60');
  assert.equal(formatStageAmount(0, 'actual', 1), '—', '实际列 0 无行场景显示 —');
  assert.equal(formatStageAmount(2.6, 'actual', 3), '$2.60');
  assert.equal(formatStageAmount(0, 'estimated', 0), '—', '全未知阶段不冒充 0');
  assert.equal(formatUsd(4.6), '$4.60');
});

test('#347 三态合计：unknown 不进金额，汇总与明细逐笔对账一致', () => {
  // 对账：mock 汇总必须能由 mock 明细聚合复现（QA 拿两张表互查不穿帮）
  assert.deepEqual(aggregateStages(MOCK_CALLS.items), MOCK_SUMMARY.byStage);
  assert.equal(knownSpend(MOCK_SUMMARY), 5.4, 'actual 4.80 + estimated 0.60；unknown 与本机 0 不混入假账');
  assert.equal(MOCK_SUMMARY.budget.spent.actual, 4.8);
  assert.equal(MOCK_SUMMARY.budget.spent.estimated, 0.6);
  assert.equal(MOCK_SUMMARY.budget.spent.unknownCalls, 2);
  assert.equal(MOCK_SUMMARY.totals.calls, 8);
  assert.equal(MOCK_SUMMARY.totals.ok, 7);
  assert.equal(MOCK_SUMMARY.totals.failed, 1);

  // voice 阶段：2 笔 unknown + 1 笔本机 estimated=0 ——「未知列不落 0、估算列显示 0」的验收样本
  const voice = MOCK_SUMMARY.byStage.find(item => item.stage === 'voice')!;
  assert.equal(voice.unknownCalls, 2);
  assert.equal(voice.estimated, 0, '本机估算合计为 0（有据 0）');
  assert.equal(knownCallsOf(voice), 1, '3 笔调用中 1 笔有已知计价');
  assert.equal(formatStageAmount(voice.estimated, 'estimated', knownCallsOf(voice)), '$0.00');
  assert.equal(formatStageUnknown(voice.unknownCalls), '未知（2 笔）');

  // 未知笔数只计数不计钱；状态与金额不一致时按未知处理（宁可少算不虚报 0）
  const mixed = aggregateStages([
    row({ id: 'a', costBasis: 'unknown', costAmount: null }),
    row({ id: 'b', costBasis: 'actual', costAmount: null }),
    row({ id: 'c', costBasis: 'estimated', costAmount: 0.5 }),
    row({ id: 'd', costBasis: 'estimated', costAmount: 0 }),
  ]);
  assert.equal(mixed[0]!.unknownCalls, 2, 'null 金额一律归未知');
  assert.equal(mixed[0]!.actual, 0);
  assert.equal(mixed[0]!.estimated, 0.5, 'estimated=0 的本机行不进 unknown，也不加钱');
  assert.equal(mixed[0]!.calls, 4);
});

test('#347 预算判定与进度：C10 ≥ 语义（spent==limit 即超限），只按已知金额', () => {
  assert.equal(isOverLimit(MOCK_SUMMARY), true, '5.40 ≥ 5.00 超限');
  assert.equal(budgetRatio(MOCK_SUMMARY), 1, '比例钳制在 1（超限由文案表达，条不溢出）');

  const noBudget: BudgetView = { limitUsd: null, strategy: 'confirm' };
  const withoutBudget = { ...MOCK_SUMMARY, budget: { ...MOCK_SUMMARY.budget, ...noBudget } };
  assert.equal(budgetRatio(withoutBudget), null, '未设预算不渲染预算进度');
  assert.equal(isOverLimit(withoutBudget), false);

  // unknown 只有笔数不参与判定：99 笔未知也不改变「未超限」结论
  const unknownHeavy = { ...MOCK_SUMMARY, budget: { ...MOCK_SUMMARY.budget, spent: { ...MOCK_SUMMARY.budget.spent, actual: 4, estimated: 0, unknownCalls: 99 } } };
  assert.equal(isOverLimit(unknownHeavy), false, '4.00 < 5.00，未知笔数不影响超限');

  // C10 临界：恰好等于预算 → 超限（≥ 语义，拦截侧）；差 0.01 → 未超限
  const exactlyAt = { ...MOCK_SUMMARY, budget: { ...MOCK_SUMMARY.budget, spent: { ...MOCK_SUMMARY.budget.spent, actual: 4.4, estimated: 0.6, unknownCalls: 0 } } };
  assert.equal(isOverLimit(exactlyAt), true, '恰好 5.00 即超限（C10 ≥ 语义）');
  const underByACent = { ...MOCK_SUMMARY, budget: { ...MOCK_SUMMARY.budget, spent: { ...MOCK_SUMMARY.budget.spent, actual: 4.39, estimated: 0.6, unknownCalls: 0 } } };
  assert.equal(isOverLimit(underByACent), false, '4.99 < 5.00 放行');

  // 输入校验：留空=清除（limitUsd:null）；其余必须 >0 的有限数
  assert.deepEqual(validateBudgetLimit(''), { ok: true, value: null });
  assert.equal(validateBudgetLimit('5.5').ok, true);
  assert.deepEqual(validateBudgetLimit(' 5.5 '), { ok: true, value: 5.5 });
  for (const bad of ['0', '-1', 'abc', '1e12']) {
    assert.equal(validateBudgetLimit(bad).ok, false, `应拒绝：${bad}`);
  }
});

test('#347 超限提示与确认窗口：仅 confirm 策略出按钮，窗口文案含截止时间（裁决①）', () => {
  const confirm: BudgetView = { limitUsd: 5, strategy: 'confirm' };
  const stop: BudgetView = { limitUsd: 5, strategy: 'stop' };
  const none: BudgetView = { limitUsd: null, strategy: 'stop' };

  assert.match(budgetNotice(confirm, true) ?? '', /confirm 策略/);
  assert.match(budgetNotice(confirm, true) ?? '', /10 分钟续行窗口/);
  assert.match(budgetNotice(stop, true) ?? '', /stop 策略/);
  assert.match(budgetNotice(stop, true) ?? '', /拦截/);
  assert.equal(budgetNotice(confirm, false), null, '未超限不出横幅');
  assert.equal(budgetNotice(none, true), null, '未设预算不出横幅');

  assert.equal(canConfirmContinue(confirm, true), true);
  assert.equal(canConfirmContinue(stop, true), false, 'stop 只拦截，无确认按钮');
  assert.equal(canConfirmContinue(confirm, false), false, '未超限不给按钮');

  assert.equal(grantWindowText(null), null, '未授权不出窗口文案');
  const window = grantWindowText('2026-12-23T12:34:00.000Z') ?? '';
  assert.match(window, /已授权续行至/);
  assert.match(window, /\d{2}:\d{2}/, '窗口必须带截止时刻');
  assert.match(window, /10 分钟窗口/);
});

test('#347 阶段筛选与标签', () => {
  assert.equal(filterByStage(MOCK_CALLS.items, 'all').length, 8);
  assert.equal(filterByStage(MOCK_CALLS.items, 'voice').length, 3);
  assert.equal(filterByStage(MOCK_CALLS.items, 'nope').length, 0);
  assert.notEqual(filterByStage(MOCK_CALLS.items, 'all'), filterByStage(MOCK_CALLS.items, 'all'), '每次返回新数组，防共享引用被就地改');

  assert.deepEqual(stageOptions(MOCK_SUMMARY, []), ['storyboard', 'voice', 'source', 'render']);
  assert.equal(stageLabel('voice'), '语音');
  assert.equal(stageLabel('custom-stage'), 'custom-stage', '未知阶段原样透出，不吞');
});
