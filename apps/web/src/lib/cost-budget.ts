/**
 * #347 资源消耗与生成成本管理（前端）——纯逻辑层。
 *
 * 三态不变量（issue 红线）：
 * - `actual`（真实账单）、`estimated`（按单价推算）、`unknown`（无计价数据）；
 * - **unknown 永不参与金额合计，也永不被渲染成 0**——只能显示为「未知」；
 * - 预算只按已知金额（actual + estimated）判定超限，unknown 不计入分母也不粉饰为 0。
 *
 * 响应形状是按 doc/V1.9.5_issues.md §#347 拟的候选契约，以 James 的契约检查点为准；
 * 本层不发请求，组件层 fetch 四条 API 路径，404 时回落这里的 mock 夹具。
 */

export type CostState = 'actual' | 'estimated' | 'unknown';
export type BudgetStrategy = 'stop' | 'confirm';

/** 单阶段三态合计。unknown 只有笔数，没有金额。 */
export type StageTotals = {
  stage: string;
  actual: number;
  estimated: number;
  unknownCount: number;
  calls: number;
};

export type BudgetState = {
  /** null = 未设置预算；预算只按已知金额比对。 */
  limit: number | null;
  currency: string;
  strategy: BudgetStrategy | null;
};

export type CostSummary = {
  currency: string;
  actual: number;
  estimated: number;
  unknownCount: number;
  calls: number;
  stages: StageTotals[];
  budget: BudgetState;
};

/** 明细行：unknown 时 costUsd 必须为 null（禁止用 0 冒充）。 */
export type CostCallRow = {
  id: string;
  at: string;
  stage: string;
  provider: string;
  model: string;
  tokenIn: number | null;
  tokenOut: number | null;
  durationMs: number | null;
  costState: CostState;
  costUsd: number | null;
};

export type CostCallsPage = {
  calls: CostCallRow[];
  total: number;
  page: number;
  pageSize: number;
};

export const COST_STAGES = ['source', 'storyboard', 'voice', 'render', 'export'] as const;
export const COST_STAGE_LABELS: Record<string, string> = {
  source: '资料',
  storyboard: '分镜',
  voice: '语音',
  render: '渲染',
  export: '导出',
};

export const stageLabel = (stage: string): string => COST_STAGE_LABELS[stage] ?? stage;

/** 金额统一两位小数；未知态不走这里（由 formatCostCell 兜住）。 */
export function formatUsd(value: number, currency = 'USD'): string {
  const symbol = currency === 'USD' ? '$' : `${currency} `;
  const safe = Number.isFinite(value) ? value : 0;
  return `${symbol}${safe.toFixed(2)}`;
}

/**
 * 明细金额单元格：三态各自长什么样。
 * unknown → 「未知」；estimated → 金额+（估算）；actual → 金额。
 * 任何态都不会把未知数据渲染成 0。
 */
export function formatCostCell(state: CostState, usd: number | null, currency = 'USD'): string {
  if (state === 'unknown') return '未知';
  if (usd === null || !Number.isFinite(usd)) return '未知';
  return state === 'estimated' ? `${formatUsd(usd, currency)}（估算）` : formatUsd(usd, currency);
}

/** 汇总表实际/估算列：有钱才显示金额，没有数据显示 —（不显示 0，避免把「无此态」误读成 0 元）。 */
export function formatStageAmount(value: number, currency = 'USD'): string {
  return value > 0 ? formatUsd(value, currency) : '—';
}

/** 汇总表未知列：有未知笔数显示「未知（N 笔）」，没有显示 —；永远不出现裸 0。 */
export function formatStageUnknown(unknownCount: number): string {
  return unknownCount > 0 ? `未知（${unknownCount} 笔）` : '—';
}

/** 已知花费 = actual + estimated；unknown 不参与（不为 0，也不加进合计）。 */
export function knownSpend(summary: Pick<CostSummary, 'actual' | 'estimated'>): number {
  return round2(summary.actual + summary.estimated);
}

/**
 * 进度条比例（0..1，已知花费 / 预算）。
 * 未设预算返回 null（组件据此不渲染预算进度，只展示花费）。
 */
export function budgetRatio(summary: CostSummary): number | null {
  const limit = summary.budget.limit;
  if (limit === null || !Number.isFinite(limit) || limit <= 0) return null;
  const ratio = knownSpend(summary) / limit;
  return Math.max(0, Math.min(1, ratio));
}

/** 超限判定：只比已知金额；未设预算永不算超限。 */
export function isOverLimit(summary: CostSummary): boolean {
  const limit = summary.budget.limit;
  if (limit === null || !Number.isFinite(limit) || limit <= 0) return false;
  return knownSpend(summary) > limit;
}

/** 超限提示：stop=拦截口径，confirm=可确认继续；未设/未超限返回 null（不出横幅）。 */
export function budgetNotice(budget: BudgetState, overLimit: boolean): string | null {
  if (!overLimit || budget.limit === null) return null;
  if (budget.strategy === 'stop') {
    return `已超预算上限（${formatUsd(budget.limit, budget.currency)}，stop 策略）：新的生成任务将被拦截，请提高预算或等待账单归零。`;
  }
  if (budget.strategy === 'confirm') {
    return `已超预算上限（${formatUsd(budget.limit, budget.currency)}，confirm 策略）：可确认后继续执行，或先提高预算。`;
  }
  return null;
}

/** 「确认继续」按钮只在 confirm 策略且已超限时出现（stop 策略只有拦截提示，无按钮）。 */
export function canConfirmContinue(budget: BudgetState, overLimit: boolean): boolean {
  return budget.strategy === 'confirm' && overLimit;
}

/** 预算输入校验：留空=清除预算；其余必须是 >0 的有限数字。 */
export function validateBudgetLimit(raw: string): { ok: true; value: number | null } | { ok: false; message: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: null };
  const value = Number(trimmed);
  if (!Number.isFinite(value)) return { ok: false, message: '预算必须是数字' };
  if (value <= 0) return { ok: false, message: '预算必须大于 0；留空表示清除预算' };
  if (value > 1_000_000_000) return { ok: false, message: '预算数值过大' };
  return { ok: true, value: round2(value) };
}

export function validateStrategy(raw: string): { ok: true; value: BudgetStrategy } | { ok: false; message: string } {
  if (raw === 'stop' || raw === 'confirm') return { ok: true, value: raw };
  return { ok: false, message: '策略只支持 stop 或 confirm' };
}

/** 阶段筛选：'all' 放行全部。 */
export function filterByStage<T extends { stage: string }>(rows: readonly T[], stage: string): T[] {
  if (!stage || stage === 'all') return [...rows];
  return rows.filter(row => row.stage === stage);
}

/** 阶段下拉选项：按出现顺序去重（汇总优先，明细兜底）。 */
export function stageOptions(summary: CostSummary | null, calls: readonly CostCallRow[] = []): string[] {
  const seen: string[] = [];
  const push = (stage: string) => { if (stage && !seen.includes(stage)) seen.push(stage); };
  summary?.stages.forEach(item => push(item.stage));
  calls.forEach(item => push(item.stage));
  return seen;
}

/** 由明细聚出阶段合计——mock 兜底与测试共用，口径与后端 summary 一致。 */
export function aggregateStages(calls: readonly CostCallRow[]): StageTotals[] {
  const map = new Map<string, StageTotals>();
  for (const call of calls) {
    const bucket = map.get(call.stage) ?? { stage: call.stage, actual: 0, estimated: 0, unknownCount: 0, calls: 0 };
    bucket.calls += 1;
    if (call.costState === 'unknown' || call.costUsd === null) bucket.unknownCount += 1;
    else if (call.costState === 'estimated') bucket.estimated = round2(bucket.estimated + call.costUsd);
    else bucket.actual = round2(bucket.actual + call.costUsd);
    map.set(call.stage, bucket);
  }
  return [...map.values()];
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

// ---------------------------------------------------------------------------
// Mock 夹具：James 后端未就绪时组件回落到这些数据（对接路径已按契约就位）。
// 刻意覆盖三种态与超限场景：actual、estimated、unknown（null 金额）、known>limit。
// ---------------------------------------------------------------------------

export const MOCK_PROJECT_ID = 'mock-project';

export const MOCK_CALLS: CostCallsPage = {
  calls: [
    { id: 'c1', at: '2026-12-23T18:00:00.000Z', stage: 'storyboard', provider: 'ollama', model: 'qwen3:4b', tokenIn: 12_400, tokenOut: 3_900, durationMs: 41_200, costState: 'actual', costUsd: 2.4 },
    { id: 'c2', at: '2026-12-23T18:04:00.000Z', stage: 'storyboard', provider: 'ollama', model: 'qwen3:4b', tokenIn: 8_100, tokenOut: 2_600, durationMs: 33_800, costState: 'estimated', costUsd: 0.6 },
    { id: 'c3', at: '2026-12-23T18:07:00.000Z', stage: 'voice', provider: 'mimo', model: 'mimo-v2.5-tts', tokenIn: null, tokenOut: null, durationMs: 52_400, costState: 'unknown', costUsd: null },
    { id: 'c4', at: '2026-12-23T18:09:00.000Z', stage: 'voice', provider: 'f5-tts', model: 'f5-local', tokenIn: null, tokenOut: null, durationMs: 61_000, costState: 'unknown', costUsd: null },
    { id: 'c5', at: '2026-12-23T18:12:00.000Z', stage: 'source', provider: 'ollama', model: 'qwen3:4b', tokenIn: 4_500, tokenOut: 1_100, durationMs: 12_600, costState: 'actual', costUsd: 0.4 },
    { id: 'c6', at: '2026-12-23T18:20:00.000Z', stage: 'render', provider: 'local', model: 'ffmpeg', tokenIn: null, tokenOut: null, durationMs: 96_000, costState: 'actual', costUsd: 1.8 },
  ],
  total: 6,
  page: 1,
  pageSize: 20,
};

/**
 * 汇总由明细聚合而成（QA 对账口径：stages/三态合计与明细逐笔可对上），
 * 刻意留一个「只有未知、已知为 0」的 voice 阶段，用来验收「未知列不落 0」。
 */
const MOCK_STAGE_TOTALS = aggregateStages(MOCK_CALLS.calls);

export const MOCK_SUMMARY: CostSummary = {
  currency: 'USD',
  actual: MOCK_STAGE_TOTALS.reduce((sum, item) => sum + item.actual, 0),
  estimated: MOCK_STAGE_TOTALS.reduce((sum, item) => sum + item.estimated, 0),
  unknownCount: MOCK_STAGE_TOTALS.reduce((sum, item) => sum + item.unknownCount, 0),
  calls: MOCK_CALLS.total,
  stages: MOCK_STAGE_TOTALS,
  // known 5.20 > limit 5.00：默认即超限场景，用于验收横幅与 confirm 按钮。
  budget: { limit: 5, currency: 'USD', strategy: 'confirm' },
};

export const MOCK_BUDGET: BudgetState = MOCK_SUMMARY.budget;
