/**
 * #347 成本与预算（前端）渲染断言：renderToStaticMarkup 纯字符串断言，
 * 仿 preflight-panel-render.tsx——不起浏览器、不发请求，验三态展示与裁决红线。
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
import { MOCK_CALLS, MOCK_SUMMARY, type BudgetView } from '../src/lib/cost-budget';

const html = (node: ReturnType<typeof createElement>): string => renderToStaticMarkup(node);

const confirmBudget: BudgetView = { limitUsd: 5, strategy: 'confirm' };
const stopBudget: BudgetView = { limitUsd: 5, strategy: 'stop' };
const noBudget: BudgetView = { limitUsd: null, strategy: 'stop' };

test('#347 进度条：已知金额分段进条，未知只以笔数提示、不进条不落 0', () => {
  const meter = html(createElement(CostMeter, { summary: MOCK_SUMMARY }));

  assert.ok(meter.includes('cost-meter-track over'), '超限时轨道带 over 态');
  assert.ok(meter.includes('cost-meter-actual'), '实际段存在');
  assert.ok(meter.includes('cost-meter-estimated'), '估算段存在');
  assert.ok(meter.includes('未知 2 笔（不计入合计）'), '未知以笔数提示且声明不进合计');
  assert.ok(meter.includes('已知花费 $5.40 / 预算 $5.00 · 已超限'), '已知花费=4.80+0.60，超限文案如实');
  assert.ok(!meter.includes('$0.00'), '进度条图例不渲染 $0.00（0 属明细/汇总层的有据展示）');

  const noLimit = html(createElement(CostMeter, { summary: { ...MOCK_SUMMARY, budget: { ...MOCK_SUMMARY.budget, limitUsd: null } } }));
  assert.ok(noLimit.includes('未设预算'), '未设预算不假装有进度');
  assert.ok(!noLimit.includes('cost-meter-actual'), '未设预算不渲染分段');
});

test('#347 汇总表：未知列「未知（N 笔）」、本机估算列 $0.00、阶段筛选生效', () => {
  const all = html(createElement(CostSummaryTable, { summary: MOCK_SUMMARY, stage: 'all' }));
  assert.ok(all.includes('未知（2 笔）'), '未知列带「未知」前缀');
  assert.ok(!all.includes('<td class="num">0</td>'), '不出现裸 0 单元格（有据 0 带 $ 与（估算）标注）');
  assert.ok(all.includes('$0.00'), '本机 estimated=0 如实显示 $0.00（裁决②）');
  assert.ok(all.includes('语音'), '阶段标签中文化');
  assert.ok(all.includes('$2.60'), 'storyboard 实际合计展示');

  const voiceOnly = html(createElement(CostSummaryTable, { summary: MOCK_SUMMARY, stage: 'voice' }));
  assert.ok(voiceOnly.includes('未知（2 笔）'), '筛选后仍展示该阶段未知笔数');
  assert.ok(voiceOnly.includes('$0.00'), 'voice 阶段本机估算 0 显示 $0.00');
  assert.ok(!voiceOnly.includes('$2.60'), '筛选后不泄漏其他阶段金额');

  const none = html(createElement(CostSummaryTable, { summary: MOCK_SUMMARY, stage: 'export' }));
  assert.ok(none.includes('暂无数据'), '空筛选结果有明确空态');
});

test('#347 明细表：三态金额列 + 状态列，未知绝不显示 0、本机估算显示 $0.00（估算）', () => {
  const table = html(createElement(CostCallsTable, { rows: MOCK_CALLS.items, currency: 'USD' }));

  assert.match(table, /<td class="num unknown" title="[^"]*">未知<\/td>/, 'unknown 行金额=「未知」且带计价依据 title');
  assert.ok(table.includes('$0.00（估算）'), '本机行金额=$0.00（估算）（裁决②）');
  assert.ok(table.includes('$0.60（估算）'), '在线估算行带（估算）标注');
  assert.ok(table.includes('$2.40'), 'actual 行正常显示金额');
  assert.ok(table.includes('f5-local/f5-tts'), '本机模型行可见');
  assert.ok(table.includes('失败'), '状态列展示失败行（费用不吞）');
  assert.ok(table.includes('本机推理，无账单'), '计价依据通过 title 透出');
  assert.ok(!table.includes('>0<'), '任何金额单元格都不出现裸 0');
  assert.ok(table.includes('—'), '无 token 的行用 — 占位而非 0');
});

test('#347 超限横幅：confirm 出按钮+窗口文案，stop 只拦截，未超限不出横幅', () => {
  const onConfirm = () => {};
  const confirmNotice = html(createElement(CostBudgetNotice, {
    budget: confirmBudget, overLimit: true, grantUntil: null, confirming: false, onConfirm,
  }));
  assert.ok(confirmNotice.includes('确认继续</button>'), 'confirm 策略有确认按钮');
  assert.ok(!confirmNotice.includes('已授权续行'), '未授权时不显示窗口文案');

  const grantedNotice = html(createElement(CostBudgetNotice, {
    budget: confirmBudget, overLimit: true, grantUntil: '2026-12-23T12:34:00.000Z', confirming: false, onConfirm,
  }));
  assert.ok(grantedNotice.includes('已授权续行至'), '授权后显示续行窗口（裁决① 非一次性）');
  assert.ok(grantedNotice.includes('10 分钟窗口'), '窗口时长如实');
  assert.ok(grantedNotice.includes('刷新授权窗口</button>'), '按钮转为刷新窗口（可续期，不是一次性）');

  const confirmingNotice = html(createElement(CostBudgetNotice, {
    budget: confirmBudget, overLimit: true, grantUntil: null, confirming: true, onConfirm,
  }));
  assert.ok(confirmingNotice.includes('确认中'), '提交中禁用态文案');
  assert.ok(confirmingNotice.includes('disabled'), '提交中按钮禁用');

  const stopNotice = html(createElement(CostBudgetNotice, {
    budget: stopBudget, overLimit: true, grantUntil: null, confirming: false, onConfirm,
  }));
  assert.ok(stopNotice.includes('stop 策略'), 'stop 策略提示如实');
  assert.ok(!stopNotice.includes('</button>'), 'stop 策略没有确认按钮');

  assert.equal(html(createElement(CostBudgetNotice, {
    budget: confirmBudget, overLimit: false, grantUntil: null, confirming: false, onConfirm,
  })), '', '未超限不渲染横幅');
  assert.equal(html(createElement(CostBudgetNotice, {
    budget: noBudget, overLimit: true, grantUntil: null, confirming: false, onConfirm,
  })), '', '未设预算不渲染横幅');
});

test('#347 设置页容器：挂载即有标题与项目选择器，未选项目时给引导', () => {
  const shell = html(createElement(CostBudget, {}));
  assert.ok(shell.includes('成本与预算'), '区块标题存在');
  assert.ok(shell.includes('id="cost-project"'), '全局设置页提供项目选择器（API 为项目作用域）');
  assert.ok(shell.includes('请选择一个项目查看成本与预算。'), '未选项目时不假装有数据');
  assert.ok(shell.includes('实际 / 估算 / 未知'), '说明文案点名三态');
  assert.ok(shell.includes('本机推理为有据 $0.00 估算'), '裁决②口径写进说明');

  const scoped = html(createElement(CostBudget, { projectId: 'p1' }));
  assert.ok(!scoped.includes('id="cost-project"'), '指定 projectId 时不再出选择器');
});
