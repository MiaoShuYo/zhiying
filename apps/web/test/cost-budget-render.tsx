/**
 * #347 成本与预算（前端）渲染断言：renderToStaticMarkup 纯字符串断言，
 * 仿 preflight-panel-render.tsx——不起浏览器、不发请求，直接验三态展示红线。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  CostBudget,
  CostBudgetNotice,
  CostCallsTable,
  CostMeter,
  CostSummaryTable,
} from '../src/components/cost-budget';
import { MOCK_CALLS, MOCK_SUMMARY, type BudgetState } from '../src/lib/cost-budget';

const html = (node: ReturnType<typeof createElement>): string => renderToStaticMarkup(node);

const confirmBudget: BudgetState = { limit: 5, currency: 'USD', strategy: 'confirm' };
const stopBudget: BudgetState = { limit: 5, currency: 'USD', strategy: 'stop' };
const noBudget: BudgetState = { limit: null, currency: 'USD', strategy: null };

test('#347 进度条：已知金额分段进条，未知只以笔数提示、不进条不落 0', () => {
  const meter = html(createElement(CostMeter, { summary: MOCK_SUMMARY }));

  assert.ok(meter.includes('cost-meter-track over'), '超限时轨道带 over 态');
  assert.ok(meter.includes('cost-meter-actual'), '实际段存在');
  assert.ok(meter.includes('cost-meter-estimated'), '估算段存在');
  assert.ok(meter.includes('未知 2 笔（不计入合计）'), '未知以笔数提示且声明不进合计');
  assert.ok(meter.includes('已知花费 $5.20 / 预算 $5.00 · 已超限'), '已知花费=4.60+0.60，超限文案如实');
  assert.ok(!meter.includes('$0.00'), '任何态都不得渲染 $0.00');

  const noLimit = html(createElement(CostMeter, { summary: { ...MOCK_SUMMARY, budget: noBudget } }));
  assert.ok(noLimit.includes('未设预算'), '未设预算不假装有进度');
  assert.ok(!noLimit.includes('cost-meter-actual'), '未设预算不渲染分段');
});

test('#347 汇总表：未知列显示「未知（N 笔）」而非 0，阶段筛选生效', () => {
  const all = html(createElement(CostSummaryTable, { summary: MOCK_SUMMARY, stage: 'all' }));
  assert.ok(all.includes('未知（2 笔）'), '未知列带「未知」前缀');
  assert.ok(!all.includes('<td class="num">0</td>'), '金额/未知列不出现裸 0 单元格');
  assert.ok(all.includes('语音'), '阶段标签中文化');
  assert.ok(all.includes('$4.60') || all.includes('$2.40'), '实际金额按阶段展示');

  const voiceOnly = html(createElement(CostSummaryTable, { summary: MOCK_SUMMARY, stage: 'voice' }));
  assert.ok(voiceOnly.includes('未知（2 笔）'), '筛选后仍展示该阶段未知笔数');
  assert.ok(!voiceOnly.includes('$2.40'), '筛选后不泄漏其他阶段金额');

  const none = html(createElement(CostSummaryTable, { summary: MOCK_SUMMARY, stage: 'export' }));
  assert.ok(none.includes('暂无数据'), '空筛选结果有明确空态');
});

test('#347 明细表：金额列三态渲染（未知/估算/实际），未知绝不显示 0', () => {
  const rows = html(createElement(CostCallsTable, { calls: MOCK_CALLS.calls, currency: 'USD' }));

  assert.ok(rows.includes('<td class="num unknown">未知</td>'), 'unknown 行金额=「未知」');
  assert.ok(rows.includes('$0.60（估算）'), 'estimated 行带（估算）标注');
  assert.ok(rows.includes('$2.40'), 'actual 行正常显示金额');
  assert.ok(rows.includes('mimo/mimo-v2.5-tts'), '模型列展示 provider/model');
  assert.ok(!rows.includes('$0.00'), '明细不出现 $0.00');
  assert.ok(rows.includes('—'), '无 token 的行用 — 占位而非 0');
});

test('#347 超限横幅：confirm 出「确认继续」按钮，stop 只拦截，未超限不出横幅', () => {
  const onConfirm = () => {};
  const confirmNotice = html(createElement(CostBudgetNotice, {
    budget: confirmBudget, overLimit: true, confirming: false, confirmed: false, onConfirm,
  }));
  assert.ok(confirmNotice.includes('确认继续</button>'), 'confirm 策略有确认按钮');
  assert.ok(!confirmNotice.includes('已确认继续'), '未确认时不显示已确认态');

  const confirmedNotice = html(createElement(CostBudgetNotice, {
    budget: confirmBudget, overLimit: true, confirming: false, confirmed: true, onConfirm,
  }));
  assert.ok(confirmedNotice.includes('已确认继续</button>'), '确认后按钮变已确认态');
  assert.ok(confirmedNotice.includes('disabled'), '已确认后按钮禁用防重复提交');

  const stopNotice = html(createElement(CostBudgetNotice, {
    budget: stopBudget, overLimit: true, confirming: false, confirmed: false, onConfirm,
  }));
  assert.ok(stopNotice.includes('stop 策略'), 'stop 策略提示如实');
  assert.ok(!stopNotice.includes('确认继续</button>'), 'stop 策略没有确认按钮');

  assert.equal(html(createElement(CostBudgetNotice, {
    budget: confirmBudget, overLimit: false, confirming: false, confirmed: false, onConfirm,
  })), '', '未超限不渲染横幅');
  assert.equal(html(createElement(CostBudgetNotice, {
    budget: noBudget, overLimit: true, confirming: false, confirmed: false, onConfirm,
  })), '', '未设预算不渲染横幅');
});

test('#347 设置页容器：挂载即有标题与项目选择器，未选项目时给引导', () => {
  const shell = html(createElement(CostBudget, {}));
  assert.ok(shell.includes('成本与预算'), '区块标题存在');
  assert.ok(shell.includes('id="cost-project"'), '全局设置页提供项目选择器（API 为项目作用域）');
  assert.ok(shell.includes('请选择一个项目查看成本与预算。'), '未选项目时不假装有数据');
  assert.ok(shell.includes('实际 / 估算 / 未知'), '说明文案点名三态');

  const scoped = html(createElement(CostBudget, { projectId: 'p1' }));
  assert.ok(!scoped.includes('id="cost-project"'), '指定 projectId 时不再出选择器');
});
