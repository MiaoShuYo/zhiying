/**
 * #347 资源成本账本与预算准入（契约：doc/V1.9.5_347_contract.md）。
 *
 * - 三态费用：actual（上游账单字段）/ estimated（单价表或本机规则推算，附依据）/
 *   unknown（无计价数据，costAmount 严格 null，禁止 0 充当未知）。
 * - 预算：调用**前** `assertBudgetAllows` 单事务「读花费+读授权窗口+写 pending 占位」；
 *   超限按策略抛 402（stop）/409（confirm，需 10 分钟续行窗口），不发起上游调用。
 * - 绝不记录或回显任何凭证；costNote 只写计价依据。
 */
import { Prisma } from '@prisma/client';
import { db } from './db';

// ────────────────────────────── 单价表 ──────────────────────────────

/** 单价表版本：进 costNote，QA 夹具与断言按此对齐。 */
export const PRICE_TABLE_VERSION = 'v1-2026-12-23';

export type PriceEntry = { inputUsdPerM: number; outputUsdPerM: number; source: string };

/** 在线模型单价（USD / 1M tokens）。source 随 costNote 透出，便于核价与更正。 */
const PRICE_TABLE: Record<string, PriceEntry> = {
  'mimo-v2.5-tts-voiceclone': { inputUsdPerM: 0.1, outputUsdPerM: 0.2, source: 'MiMo 定价页占位价（核价后更新 PRICE_TABLE_VERSION）' },
  'mimo-v2.5': { inputUsdPerM: 0.1, outputUsdPerM: 0.2, source: 'MiMo 定价页占位价（核价后更新 PRICE_TABLE_VERSION）' },
};

/** 本地推理 provider（无账单）：裁决③ —— estimated=0 + 依据「本机推理，无账单」。 */
const LOCAL_PROVIDERS = new Set(['ollama-local', 'f5', 'local', 'python-f5']);

export function isLocalProvider(provider: string): boolean {
  return LOCAL_PROVIDERS.has(provider) || provider.startsWith('ollama');
}

export type CostVerdict = { costAmount: number | null; costBasis: 'actual' | 'estimated' | 'unknown'; costNote: string };

/**
 * 单次调用的费用判定（裁决③ + 契约 §2）：
 * 上游账单字段 → actual；本机 provider → estimated 0（有据）；单价表可算 → estimated；
 * 其余 → unknown（null，绝不折 0）。
 */
export function priceCall(input: {
  provider: string;
  model: string;
  tokenIn?: number | null;
  tokenOut?: number | null;
  /** 上游返回的真实账单金额（如有）。 */
  upstreamCost?: number | null;
  /** 账单字段名（actual 的依据）。 */
  upstreamCostField?: string;
}): CostVerdict {
  if (typeof input.upstreamCost === 'number' && Number.isFinite(input.upstreamCost) && input.upstreamCost >= 0) {
    return { costAmount: input.upstreamCost, costBasis: 'actual', costNote: `上游账单字段 ${input.upstreamCostField ?? 'cost'}` };
  }
  if (isLocalProvider(input.provider)) {
    return { costAmount: 0, costBasis: 'estimated', costNote: `本机推理，无账单（${PRICE_TABLE_VERSION} 本地规则）` };
  }
  const entry = PRICE_TABLE[input.model];
  if (entry) {
    if (input.tokenIn == null && input.tokenOut == null) {
      return { costAmount: null, costBasis: 'unknown', costNote: `单价表 ${PRICE_TABLE_VERSION} 有 ${input.model} 条目但上游未返回 usage，无法推算` };
    }
    const amount = ((input.tokenIn ?? 0) * entry.inputUsdPerM + (input.tokenOut ?? 0) * entry.outputUsdPerM) / 1_000_000;
    return {
      costAmount: Math.round(amount * 1e6) / 1e6,
      costBasis: 'estimated',
      costNote: `单价表 ${PRICE_TABLE_VERSION} @ ${input.model}（in ${entry.inputUsdPerM}/M、out ${entry.outputUsdPerM}/M，${entry.source}）`,
    };
  }
  return { costAmount: null, costBasis: 'unknown', costNote: `无账单且单价表 ${PRICE_TABLE_VERSION} 无 ${input.provider}/${input.model} 条目` };
}

/** pending 单次调用的占位上限估计（用于并发准入计数）；本机 0、未知 null。 */
export function reserveCapUsd(provider: string, model: string): number | null {
  if (isLocalProvider(provider)) return 0;
  const entry = PRICE_TABLE[model];
  if (!entry) return null;
  // 假定单次调用 ≤ 2K 输入 + 4K 输出 tokens 的保守上限。
  return Math.round(((2048 * entry.inputUsdPerM + 4096 * entry.outputUsdPerM) / 1_000_000) * 1e6) / 1e6;
}

// ────────────────────────────── 错误 ──────────────────────────────

export class BudgetExceededError extends Error {
  readonly status: 402 | 409;
  readonly code: 'budget_exceeded' | 'budget_confirmation_required';
  readonly spent: number;
  readonly limitUsd: number;
  readonly currency: string;
  readonly hint?: string;
  constructor(input: { status: 402 | 409; code: 'budget_exceeded' | 'budget_confirmation_required'; spent: number; limitUsd: number; currency: string; hint?: string }) {
    super(input.status === 402
      ? `项目预算已用尽（已用 ${input.spent.toFixed(4)} / 限额 ${input.limitUsd} ${input.currency}），按 stop 策略停止本次调用`
      : `项目预算已用尽（已用 ${input.spent.toFixed(4)} / 限额 ${input.limitUsd} ${input.currency}），按 confirm 策略需先确认继续`);
    this.name = 'BudgetExceededError';
    this.status = input.status;
    this.code = input.code;
    this.spent = input.spent;
    this.limitUsd = input.limitUsd;
    this.currency = input.currency;
    if (input.hint) this.hint = input.hint;
  }
  toResponse() {
    return { error: this.message, code: this.code, spent: this.spent, limitUsd: this.limitUsd, currency: this.currency, ...(this.hint ? { hint: this.hint } : {}) };
  }
}

// ────────────────────────────── 预算准入 ──────────────────────────────

export type AdmissionContext = {
  projectId: string;
  provider: string;
  model: string;
  stage: string;
  taskId?: string;
  attempt?: number;
};

export type Admission = { callId: string };

/** confirm 续行窗口时长（裁决①）。 */
export const CONFIRM_WINDOW_MS = 10 * 60 * 1000;

const round4 = (value: number) => Math.round(value * 1e4) / 1e4;

async function committedSpend(tx: Prisma.TransactionClient, projectId: string): Promise<number> {
  const [committed, pending] = await Promise.all([
    tx.costCall.aggregate({
      where: { projectId, costBasis: { in: ['actual', 'estimated'] }, outcome: { not: 'pending' } },
      _sum: { costAmount: true },
    }),
    tx.costCall.aggregate({ where: { projectId, outcome: 'pending' }, _sum: { reserveAmount: true } }),
  ]);
  return round4((committed._sum.costAmount ?? 0) + (pending._sum.reserveAmount ?? 0));
}

async function validConfirmWindow(tx: Prisma.TransactionClient, projectId: string): Promise<boolean> {
  const grant = await tx.budgetEvent.findFirst({
    where: { projectId, kind: 'confirm', validUntil: { gt: new Date() } },
    orderBy: { createdAt: 'desc' },
    select: { id: true },
  });
  return grant !== null;
}

/**
 * 调用前预算准入（契约 §3）：单事务内读花费+授权窗口、按策略放行或抛 402/409、
 * 放行即写 pending 占位（并发下 SQLite 单写者串行，已入账 ≥ 限额后新调用必被拒）。
 * 抛错发生在任何上游请求之前——QA C11「上游零调用」由调用链结构保证。
 */
export async function assertBudgetAllows(context: AdmissionContext): Promise<Admission> {
  try {
    return await db.$transaction(async tx => {
      const project = await tx.project.findUnique({
        where: { id: context.projectId },
        select: { budgetLimitUsd: true, budgetCurrency: true, budgetStrategy: true },
      });
      if (!project) throw new Error('项目不存在');
      const limit = project.budgetLimitUsd;
      const reserve = reserveCapUsd(context.provider, context.model);

      if (limit !== null) {
        const spent = await committedSpend(tx, context.projectId);
        if (spent >= limit) {
          const windowOpen = await validConfirmWindow(tx, context.projectId);
          if (project.budgetStrategy === 'stop' || !windowOpen) {
            if (project.budgetStrategy === 'stop') {
              throw new BudgetExceededError({ status: 402, code: 'budget_exceeded', spent, limitUsd: limit, currency: project.budgetCurrency });
            }
            throw new BudgetExceededError({
              status: 409, code: 'budget_confirmation_required', spent, limitUsd: limit, currency: project.budgetCurrency,
              hint: 'POST /api/projects/{id}/budget/confirm 可获 10 分钟续行窗口',
            });
          }
          // strategy=confirm 且窗口有效：放行（窗口由 confirm 产生，见 §5）。
        }
      }

      const row = await tx.costCall.create({
        data: {
          projectId: context.projectId,
          taskId: context.taskId ?? null,
          stage: context.stage,
          provider: context.provider,
          model: context.model,
          outcome: 'pending',
          attempt: context.attempt ?? 1,
          reserveAmount: reserve,
        },
      });
      return { callId: row.id };
    });
  } catch (error) {
    // 拦截审计必须在事务回滚之外落盘（超限事件不随拒绝一起消失）。
    if (error instanceof BudgetExceededError) {
      await db.budgetEvent.create({
        data: {
          projectId: context.projectId, kind: 'exceeded', limitUsd: error.limitUsd, currency: error.currency,
          strategy: error.code === 'budget_exceeded' ? 'stop' : 'confirm', note: `${context.stage}/${context.provider}/${context.model}`,
        },
      }).catch(() => undefined);
    }
    throw error;
  }
}

export type FinalizeInput = {
  outcome: 'ok' | 'failed' | 'retried';
  tokenIn?: number | null;
  tokenOut?: number | null;
  durationMs?: number | null;
  upstreamCost?: number | null;
  upstreamCostField?: string;
};

/**
 * 调用结束回填占位行：按本次实际 token/账单重算三态费用，释放占位（reserveAmount=null，
 * 与 costAmount 不重复计入）。失败也回填——已知费用照记，未知保持 unknown。
 */
export async function finalizeCall(callId: string, input: FinalizeInput): Promise<void> {
  const row = await db.costCall.findUnique({ where: { id: callId }, select: { provider: true, model: true } });
  if (!row) throw new Error('账本行不存在');
  const verdict = priceCall({
    provider: row.provider,
    model: row.model,
    tokenIn: input.tokenIn,
    tokenOut: input.tokenOut,
    upstreamCost: input.upstreamCost,
    upstreamCostField: input.upstreamCostField,
  });
  await db.costCall.update({
    where: { id: callId },
    data: {
      outcome: input.outcome,
      tokenIn: input.tokenIn ?? null,
      tokenOut: input.tokenOut ?? null,
      durationMs: input.durationMs ?? null,
      costAmount: verdict.costAmount,
      costBasis: verdict.costBasis,
      costNote: verdict.costNote,
      reserveAmount: null,
    },
  });
}

// ────────────────────────────── 预算读写 ──────────────────────────────

export type BudgetView = {
  limitUsd: number | null;
  currency: string;
  strategy: 'stop' | 'confirm';
  spent: { actual: number; estimated: number; unknownCalls: number; unknownNote: string };
  remainingUsd: number | null;
  utilization: number | null;
  confirmValidUntil: string | null;
};

/** unknown 费用不计入合计的固定说明（契约 §4 unknownNote，前端 tooltip 直显）。 */
const UNKNOWN_SPEND_NOTE = '未知计价不计入合计（costAmount=null，禁止折 0）';

export type SetBudgetInput = { limitUsd: number | null; currency?: string; strategy?: 'stop' | 'confirm' };

export function validateBudgetInput(input: SetBudgetInput): { limitUsd: number | null; currency: string; strategy: 'stop' | 'confirm' } {
  if (input.limitUsd !== null && (typeof input.limitUsd !== 'number' || !Number.isFinite(input.limitUsd) || input.limitUsd < 0)) {
    throw new BudgetInputError('limitUsd 必须是非负数，或 null 表示清除预算');
  }
  const currency = (input.currency ?? 'USD').toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw new BudgetInputError('currency 必须是三位币种代码（如 USD/CNY）');
  const strategy = input.strategy ?? 'stop';
  if (strategy !== 'stop' && strategy !== 'confirm') throw new BudgetInputError('strategy 只能是 stop 或 confirm');
  return { limitUsd: input.limitUsd === null ? null : Math.round(input.limitUsd * 1e4) / 1e4, currency, strategy };
}

export class BudgetInputError extends Error {
  readonly status = 400;
  readonly code = 'invalid_budget';
  constructor(message: string) { super(message); this.name = 'BudgetInputError'; }
}

/** 设置/清除预算（API PUT）：写 budget_events(kind=set)，并作废未过期的 confirm 窗口（裁决①）。 */
export async function setBudget(projectId: string, input: SetBudgetInput): Promise<BudgetView> {
  const valid = validateBudgetInput(input);
  await db.$transaction(async tx => {
    await tx.project.update({
      where: { id: projectId },
      data: { budgetLimitUsd: valid.limitUsd, budgetCurrency: valid.currency, budgetStrategy: valid.strategy },
    });
    // 预算被重新 set → 既有续行窗口立即失效（契约 §5）。
    await tx.budgetEvent.updateMany({
      where: { projectId, kind: 'confirm', validUntil: { gt: new Date() } },
      data: { validUntil: new Date() },
    });
    await tx.budgetEvent.create({
      data: { projectId, kind: 'set', limitUsd: valid.limitUsd, currency: valid.currency, strategy: valid.strategy, note: '设置预算' },
    });
  });
  return readBudgetView(projectId);
}

/** 超限确认（API POST confirm）：开启 10 分钟续行窗口（裁决①，持久化重启有效）。 */
export async function confirmBudget(projectId: string, note?: string): Promise<{ validUntil: string }> {
  const project = await db.project.findUnique({ where: { id: projectId }, select: { budgetLimitUsd: true, budgetStrategy: true } });
  if (!project) throw new NotFoundError();
  if (project.budgetLimitUsd === null) throw new BudgetActionError('budget_not_configured', '尚未设置预算，无需确认', 400);
  if (project.budgetStrategy === 'stop') throw new BudgetActionError('budget_strategy_stop', '当前为 stop 策略，不提供确认继续通道', 409);
  const validUntil = new Date(Date.now() + CONFIRM_WINDOW_MS);
  await db.budgetEvent.create({
    data: { projectId, kind: 'confirm', limitUsd: project.budgetLimitUsd, validUntil, note: (note ?? '').slice(0, 200) },
  });
  return { validUntil: validUntil.toISOString() };
}

export class BudgetActionError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status = 409) { super(message); this.name = 'BudgetActionError'; this.code = code; this.status = status; }
}

export class NotFoundError extends Error {
  readonly status = 404;
  readonly code = 'not_found';
  constructor() { super('项目不存在'); this.name = 'NotFoundError'; }
}

export async function readBudgetView(projectId: string): Promise<BudgetView> {
  const project = await db.project.findUnique({
    where: { id: projectId },
    select: { budgetLimitUsd: true, budgetCurrency: true, budgetStrategy: true },
  });
  if (!project) throw new NotFoundError();
  const [actual, estimated, unknownCalls, grant] = await Promise.all([
    db.costCall.aggregate({ where: { projectId, costBasis: 'actual', outcome: { not: 'pending' } }, _sum: { costAmount: true } }),
    db.costCall.aggregate({ where: { projectId, costBasis: 'estimated', outcome: { not: 'pending' } }, _sum: { costAmount: true } }),
    db.costCall.count({ where: { projectId, costBasis: 'unknown', outcome: { not: 'pending' } } }),
    db.budgetEvent.findFirst({ where: { projectId, kind: 'confirm', validUntil: { gt: new Date() } }, orderBy: { createdAt: 'desc' }, select: { validUntil: true } }),
  ]);
  const spentActual = round4(actual._sum.costAmount ?? 0);
  const spentEstimated = round4(estimated._sum.costAmount ?? 0);
  const total = round4(spentActual + spentEstimated);
  const limit = project.budgetLimitUsd;
  return {
    limitUsd: limit,
    currency: project.budgetCurrency,
    strategy: project.budgetStrategy === 'confirm' ? 'confirm' : 'stop',
    spent: { actual: spentActual, estimated: spentEstimated, unknownCalls, unknownNote: UNKNOWN_SPEND_NOTE },
    remainingUsd: limit === null ? null : round4(limit - total),
    utilization: limit === null || limit === 0 ? null : Math.round((total / limit) * 1e4) / 1e4,
    confirmValidUntil: grant?.validUntil ? grant.validUntil.toISOString() : null,
  };
}

// ────────────────────────────── 汇总与明细 ──────────────────────────────

export type SummaryStageRow = { stage: string; calls: number; tokenIn: number; tokenOut: number; actual: number; estimated: number; unknownCalls: number };

export type CostSummary = {
  projectId: string;
  currency: string;
  budget: BudgetView;
  byStage: SummaryStageRow[];
  totals: { calls: number; ok: number; failed: number; retried: number };
};

export async function costSummary(projectId: string): Promise<CostSummary> {
  const project = await db.project.findUnique({ where: { id: projectId }, select: { id: true } });
  if (!project) throw new NotFoundError();
  const budget = await readBudgetView(projectId);
  const rows = await db.costCall.groupBy({
    by: ['stage'],
    where: { projectId, outcome: { not: 'pending' } },
    _count: { _all: true },
    _sum: { tokenIn: true, tokenOut: true, costAmount: true },
  });
  const byStage: SummaryStageRow[] = [];
  for (const row of rows) {
    const [actual, estimated, unknownCalls] = await Promise.all([
      db.costCall.aggregate({ where: { projectId, stage: row.stage, costBasis: 'actual', outcome: { not: 'pending' } }, _sum: { costAmount: true } }),
      db.costCall.aggregate({ where: { projectId, stage: row.stage, costBasis: 'estimated', outcome: { not: 'pending' } }, _sum: { costAmount: true } }),
      db.costCall.count({ where: { projectId, stage: row.stage, costBasis: 'unknown', outcome: { not: 'pending' } } }),
    ]);
    byStage.push({
      stage: row.stage,
      calls: row._count._all,
      tokenIn: row._sum.tokenIn ?? 0,
      tokenOut: row._sum.tokenOut ?? 0,
      actual: round4(actual._sum.costAmount ?? 0),
      estimated: round4(estimated._sum.costAmount ?? 0),
      unknownCalls,
    });
  }
  const [ok, failed, retried] = await Promise.all([
    db.costCall.count({ where: { projectId, outcome: 'ok' } }),
    db.costCall.count({ where: { projectId, outcome: 'failed' } }),
    db.costCall.count({ where: { projectId, outcome: 'retried' } }),
  ]);
  byStage.sort((a, b) => a.stage.localeCompare(b.stage));
  return { projectId, currency: budget.currency, budget, byStage, totals: { calls: ok + failed + retried, ok, failed, retried } };
}

export type CallQuery = { page?: number; pageSize?: number; stage?: string; taskId?: string };

export async function costCalls(projectId: string, query: CallQuery) {
  const project = await db.project.findUnique({ where: { id: projectId }, select: { id: true } });
  if (!project) throw new NotFoundError();
  const page = Math.max(1, Math.trunc(query.page ?? 1));
  const pageSize = Math.min(200, Math.max(1, Math.trunc(query.pageSize ?? 50)));
  const where = {
    projectId,
    outcome: { not: 'pending' as const },
    ...(query.stage ? { stage: query.stage } : {}),
    ...(query.taskId ? { taskId: query.taskId } : {}),
  };
  const [items, total] = await Promise.all([
    db.costCall.findMany({ where, orderBy: { createdAt: 'desc' }, skip: (page - 1) * pageSize, take: pageSize }),
    db.costCall.count({ where }),
  ]);
  return { items, page, pageSize, total };
}
