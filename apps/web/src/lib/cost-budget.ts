/**
 * #347 资源消耗与生成成本管理（前端）——纯逻辑层。
 *
 * 契约权威：doc/V1.9.5_347_contract.md（James 检查点，同日按 Chief 裁决定稿）。
 * 本层不发请求；组件层 fetch 四条 API，404/网络错时回落 mock 夹具并亮「Mock」徽标。
 *
 * 三条裁决（12-23 19:37，必须遵守）：
 * ① confirm = **10 分钟续行窗口**（非一次性单笔）：POST confirm 返回 grant.validUntil；
 * ② 本地 F5/Ollama = `estimated = 0` + 依据「本机推理，无账单」——**有据 0，必须能显示 $0.00**；
 * ③ unknown 严格 `costAmount = null`，**绝不计 0、绝不显示 0**，只能显示「未知」。
 *
 * 另：预算临界是 **≥ 语义**（C10：spent == limit 即拦截），不是 > 。
 */

/** 计价三态，对应后端 costBasis 字段。 */
export type CostBasis = 'actual' | 'estimated' | 'unknown';
export type BudgetStrategy = 'stop' | 'confirm';
export type CallOutcome = 'ok' | 'failed' | 'retried' | 'pending';

/** 预算视图（summary.budget 的可判定子集）。 */
export type BudgetView = {
  /** null = 未设预算；只与已知花费比较。 */
  limitUsd: number | null;
  strategy: BudgetStrategy;
};

/** 单阶段合计（byStage 行）：unknown 只有笔数，没有金额。 */
export type StageTotals = {
  stage: string;
  calls: number;
  tokenIn: number;
  tokenOut: number;
  actual: number;
  estimated: number;
  unknownCalls: number;
};

export type CostSummary = {
  projectId: string;
  currency: string;
  budget: BudgetView & {
    spent: { actual: number; estimated: number; unknownCalls: number; unknownNote?: string | null };
    /** 契约字段，展示层不依赖（本地按 limitUsd - known 自算，防 null/语义漂移）。 */
    remainingUsd: number | null;
    /** 契约字段，单位未在契约注明——展示层不依赖，进度比例自算。 */
    utilization: number;
  };
  byStage: StageTotals[];
  totals: { calls: number; ok: number; failed: number; retried: number };
};

/** 明细行 = CostCall 表字段（响应永不含凭证；unknown 时 costAmount 必须为 null）。 */
export type CostCallRow = {
  id: string;
  projectId: string;
  taskId?: string | null;
  stage: string;
  provider: string;
  model: string;
  tokenIn: number | null;
  tokenOut: number | null;
  durationMs: number | null;
  costAmount: number | null;
  costBasis: CostBasis;
  costNote: string;
  outcome: CallOutcome;
  attempt: number;
  reserveAmount?: number | null;
  createdAt: string;
};

/** GET costs/calls 响应信封。 */
export type CostCallsPage = {
  items: CostCallRow[];
  total: number;
  page: number;
  pageSize: number;
};

export const COST_STAGE_LABELS: Record<string, string> = {
  extracting: '资料提取',
  analyzing: '分析',
  source: '资料',
  storyboard: '分镜',
  storyboarding: '分镜',
  voice: '语音',
  render: '渲染',
  encoding: '编码',
  export: '导出',
};

export const stageLabel = (stage: string): string => COST_STAGE_LABELS[stage] ?? stage;

export const OUTCOME_LABELS: Record<CallOutcome, string> = {
  ok: '成功',
  failed: '失败',
  retried: '重试',
  pending: '占位',
};

/** 金额统一两位小数。 */
export function formatUsd(value: number, currency = 'USD'): string {
  const symbol = currency === 'USD' ? '$' : `${currency} `;
  const safe = Number.isFinite(value) ? value : 0;
  return `${symbol}${safe.toFixed(2)}`;
}

/**
 * 明细金额单元格（裁决②③）：
 * - unknown / 缺金额 → 「未知」（绝不 0）；
 * - estimated 含本机有据 0 → `$0.00（估算）`（必须能显示 0）；
 * - actual → 金额。
 */
export function formatCostCell(basis: CostBasis, amount: number | null, currency = 'USD'): string {
  if (basis === 'unknown') return '未知';
  if (amount === null || !Number.isFinite(amount)) return '未知';
  return basis === 'estimated' ? `${formatUsd(amount, currency)}（估算）` : formatUsd(amount, currency);
}

/**
 * 汇总表金额单元格：
 * - 该阶段没有任何已知计价行（全未知）→ `—`（不冒充 0）；
 * - 估算列有已知行但合计为 0 → `$0.00（估算）`（裁决②：本机推理的有据 0 要如实显示）；
 * - 实际列合计为 0 无行场景更常见 → `—`。
 */
export function formatStageAmount(value: number, kind: 'actual' | 'estimated', knownCalls: number, currency = 'USD'): string {
  if (kind === 'estimated') return knownCalls > 0 ? formatUsd(value, currency) : '—';
  return value > 0 ? formatUsd(value, currency) : '—';
}

/** 汇总表未知列：有未知笔数显示「未知（N 笔）」，没有显示 —；永远不出现裸 0。 */
export function formatStageUnknown(unknownCalls: number): string {
  return unknownCalls > 0 ? `未知（${unknownCalls} 笔）` : '—';
}

/** 已知花费 = actual + estimated；unknown 不参与（不为 0，也不加进合计）。 */
export function knownSpend(summary: CostSummary): number {
  return round2(summary.budget.spent.actual + summary.budget.spent.estimated);
}

/** 阶段的已知计价行数：calls - unknownCalls（决定金额列显示 0 还是 —）。 */
export function knownCallsOf(stage: Pick<StageTotals, 'calls' | 'unknownCalls'>): number {
  return Math.max(0, stage.calls - stage.unknownCalls);
}

/** 进度比例（0..1，已知花费 / 预算）；未设预算返回 null。 */
export function budgetRatio(summary: CostSummary): number | null {
  const limit = summary.budget.limitUsd;
  if (limit === null || !Number.isFinite(limit) || limit <= 0) return null;
  const ratio = knownSpend(summary) / limit;
  return Math.max(0, Math.min(1, ratio));
}

/** 超限判定（C10 ≥ 语义）：spent == limit 即拦截；未设预算永不算超限。 */
export function isOverLimit(summary: CostSummary): boolean {
  const limit = summary.budget.limitUsd;
  if (limit === null || !Number.isFinite(limit) || limit <= 0) return false;
  return knownSpend(summary) >= limit;
}

/** 超限提示：stop=拦截口径，confirm=可开续行窗口；未设/未超限返回 null。 */
export function budgetNotice(budget: BudgetView, overLimit: boolean): string | null {
  if (!overLimit || budget.limitUsd === null) return null;
  if (budget.strategy === 'stop') {
    return `已超预算上限（${formatUsd(budget.limitUsd)}，stop 策略）：新的生成任务将被拦截（402），请提高预算或等待账单归零。`;
  }
  return `已超预算上限（${formatUsd(budget.limitUsd)}，confirm 策略）：可开 10 分钟续行窗口，或先提高预算。`;
}

/** 「确认继续」按钮只在 confirm 策略且已超限时出现（stop 只有拦截提示）。 */
export function canConfirmContinue(budget: BudgetView, overLimit: boolean): boolean {
  return budget.strategy === 'confirm' && overLimit;
}

/** 续行窗口文案（裁决①）：confirm 返回 grant.validUntil，窗口 10 分钟、可刷新。 */
export function grantWindowText(validUntil: string | null): string | null {
  if (!validUntil) return null;
  return `已授权续行至 ${formatClock(validUntil)}（10 分钟窗口，过期或重设预算后失效）`;
}

/** 本地时钟 HH:MM（窗口是活体截止时间，用本地时区；行明细时间另走确定性切片）。 */
export function formatClock(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' });
}

/** 预算输入校验：留空=清除预算（limitUsd:null）；其余必须 >0 的有限数。 */
export function validateBudgetLimit(raw: string): { ok: true; value: number | null } | { ok: false; message: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: null };
  const value = Number(trimmed);
  if (!Number.isFinite(value)) return { ok: false, message: '预算必须是数字' };
  if (value <= 0) return { ok: false, message: '预算必须大于 0；留空表示清除预算' };
  if (value > 1_000_000_000) return { ok: false, message: '预算数值过大' };
  return { ok: true, value: round2(value) };
}

/** 阶段筛选：'all' 放行全部。 */
export function filterByStage<T extends { stage: string }>(rows: readonly T[], stage: string): T[] {
  if (!stage || stage === 'all') return [...rows];
  return rows.filter(row => row.stage === stage);
}

/** 阶段下拉选项：按汇总出现顺序去重（明细兜底补齐）。 */
export function stageOptions(summary: CostSummary | null, rows: readonly CostCallRow[] = []): string[] {
  const seen: string[] = [];
  const push = (stage: string) => { if (stage && !seen.includes(stage)) seen.push(stage); };
  summary?.byStage.forEach(item => push(item.stage));
  rows.forEach(item => push(item.stage));
  return seen;
}

/** 由明细聚出阶段合计——mock 兜底与测试共用，口径与后端 byStage 一致。 */
export function aggregateStages(rows: readonly CostCallRow[]): StageTotals[] {
  const map = new Map<string, StageTotals>();
  for (const row of rows) {
    const bucket = map.get(row.stage) ?? { stage: row.stage, calls: 0, tokenIn: 0, tokenOut: 0, actual: 0, estimated: 0, unknownCalls: 0 };
    bucket.calls += 1;
    bucket.tokenIn += row.tokenIn ?? 0;
    bucket.tokenOut += row.tokenOut ?? 0;
    if (row.costBasis === 'unknown' || row.costAmount === null) bucket.unknownCalls += 1;
    else if (row.costBasis === 'estimated') bucket.estimated = round2(bucket.estimated + row.costAmount);
    else bucket.actual = round2(bucket.actual + row.costAmount);
    map.set(row.stage, bucket);
  }
  return [...map.values()];
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

// ---------------------------------------------------------------------------
// Mock 夹具：James 后端未就绪时组件回落到这些数据（对接路径已按契约就位）。
// 覆盖裁决面：actual、estimated、**本机 estimated=0（有据 0）**、unknown(null)、
// 失败行、已知花费 ≥ 预算（超限场景）。
// ---------------------------------------------------------------------------

export const MOCK_PROJECT_ID = 'mock-project';

export const MOCK_CALLS: CostCallsPage = {
  items: [
    { id: 'c1', projectId: MOCK_PROJECT_ID, stage: 'storyboard', provider: 'ollama', model: 'qwen3:4b', tokenIn: 12_400, tokenOut: 3_900, durationMs: 41_200, costAmount: 2.4, costBasis: 'actual', costNote: '账单字段 billing.amount', outcome: 'ok', attempt: 1, createdAt: '2026-12-23T18:00:00.000Z' },
    { id: 'c2', projectId: MOCK_PROJECT_ID, stage: 'storyboard', provider: 'ollama', model: 'qwen3:4b', tokenIn: 8_100, tokenOut: 2_600, durationMs: 33_800, costAmount: 0.6, costBasis: 'estimated', costNote: 'priceTable v1 @ qwen3:4b，单价 X/1M tokens', outcome: 'ok', attempt: 1, createdAt: '2026-12-23T18:04:00.000Z' },
    { id: 'c3', projectId: MOCK_PROJECT_ID, stage: 'voice', provider: 'mimo', model: 'mimo-v2.5-tts', tokenIn: null, tokenOut: null, durationMs: 52_400, costAmount: null, costBasis: 'unknown', costNote: '本机推理无账单且未配置单价', outcome: 'ok', attempt: 1, createdAt: '2026-12-23T18:07:00.000Z' },
    { id: 'c4', projectId: MOCK_PROJECT_ID, stage: 'voice', provider: 'mimo', model: 'mimo-v2.5-tts', tokenIn: null, tokenOut: null, durationMs: 61_000, costAmount: null, costBasis: 'unknown', costNote: '本机推理无账单且未配置单价', outcome: 'ok', attempt: 1, createdAt: '2026-12-23T18:09:00.000Z' },
    { id: 'c5', projectId: MOCK_PROJECT_ID, stage: 'source', provider: 'ollama', model: 'qwen3:4b', tokenIn: 4_500, tokenOut: 1_100, durationMs: 12_600, costAmount: 0.4, costBasis: 'actual', costNote: '账单字段 billing.amount', outcome: 'ok', attempt: 1, createdAt: '2026-12-23T18:12:00.000Z' },
    { id: 'c6', projectId: MOCK_PROJECT_ID, stage: 'render', provider: 'local', model: 'ffmpeg', tokenIn: null, tokenOut: null, durationMs: 96_000, costAmount: 1.8, costBasis: 'actual', costNote: '账单字段 billing.amount', outcome: 'ok', attempt: 1, createdAt: '2026-12-23T18:20:00.000Z' },
    // 裁决②：本机推理 = estimated 有据 0（不是 unknown，也不是隐藏）。
    { id: 'c7', projectId: MOCK_PROJECT_ID, stage: 'voice', provider: 'f5-local', model: 'f5-tts', tokenIn: null, tokenOut: null, durationMs: 44_100, costAmount: 0, costBasis: 'estimated', costNote: '本机推理，无账单', outcome: 'ok', attempt: 1, createdAt: '2026-12-23T18:26:00.000Z' },
    // 失败行：费用照记（重试不吞失败成本），状态列可见。
    { id: 'c8', projectId: MOCK_PROJECT_ID, stage: 'storyboard', provider: 'mimo', model: 'mimo-v2.5-llm', tokenIn: 2_000, tokenOut: 400, durationMs: 9_800, costAmount: 0.2, costBasis: 'actual', costNote: '账单字段 billing.amount', outcome: 'failed', attempt: 1, createdAt: '2026-12-23T18:30:00.000Z' },
  ],
  total: 8,
  page: 1,
  pageSize: 20,
};

/**
 * 汇总由明细聚合而成（QA 对账口径：byStage/三态合计与明细逐笔可对上）。
 * known = 4.80 + 0.60 = 5.40 ≥ limit 5.00 → 默认即超限（C10 ≥ 语义）。
 * voice 阶段：2 笔 unknown + 1 笔本机 estimated=0 → 金额列与未知列的裁决样本。
 */
const MOCK_STAGE_TOTALS = aggregateStages(MOCK_CALLS.items);

export const MOCK_SUMMARY: CostSummary = {
  projectId: MOCK_PROJECT_ID,
  currency: 'USD',
  budget: {
    limitUsd: 5,
    strategy: 'confirm',
    spent: {
      actual: MOCK_STAGE_TOTALS.reduce((sum, item) => sum + item.actual, 0),
      estimated: MOCK_STAGE_TOTALS.reduce((sum, item) => sum + item.estimated, 0),
      unknownCalls: MOCK_STAGE_TOTALS.reduce((sum, item) => sum + item.unknownCalls, 0),
      unknownNote: null,
    },
    remainingUsd: round2(5 - MOCK_STAGE_TOTALS.reduce((sum, item) => sum + item.actual + item.estimated, 0)),
    utilization: MOCK_STAGE_TOTALS.reduce((sum, item) => sum + item.actual + item.estimated, 0) / 5,
  },
  byStage: MOCK_STAGE_TOTALS,
  totals: {
    calls: MOCK_CALLS.total,
    ok: MOCK_CALLS.items.filter(item => item.outcome === 'ok').length,
    failed: MOCK_CALLS.items.filter(item => item.outcome === 'failed').length,
    retried: MOCK_CALLS.items.filter(item => item.outcome === 'retried').length,
  },
};
