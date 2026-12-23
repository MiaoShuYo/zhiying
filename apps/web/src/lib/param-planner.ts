/**
 * #341 AI 自主决策与参数选择模式：模型元数据、可解释方案生成、执行前校验与降级。
 *
 * - **纯计算**：本文件不发起任何模型调用、不写库；预算快照由调用方（路由层）传入。
 * - **计价三态唯一事实源**：直接复用 #347 `cost-ledger` 的 `priceCall`——
 *   本机 provider → estimated 0（有据）、单价表条目 → estimated 推算、无条目 → unknown
 *   （costAmount 严格 null，禁止 0 充当未知），不另起一套口径。
 * - **用户覆盖不静默替换**：override 以 {field, from, to, source:'user'} 记进方案。
 * - **可解释**：每个候选带 rationale；落选候选带结构化被拒理由（四类码）。
 */
import {
  isLocalProvider,
  priceCall,
  PRICE_TABLE_VERSION,
  type CostVerdict,
} from './cost-ledger';
import type { LlmCapability, LlmConfig } from './llm/types';

// ────────────────────────────── 输入契约 ──────────────────────────────

export const PARAM_CONTENT_TYPES = ['technical-doc', 'table', 'code', 'formula', 'long-form', 'general'] as const;
export type ParamContentType = (typeof PARAM_CONTENT_TYPES)[number];

export function isParamContentType(value: unknown): value is ParamContentType {
  return typeof value === 'string' && (PARAM_CONTENT_TYPES as readonly string[]).includes(value);
}

/** 内容类型 → 硬性能力要求与默认温度（可解释文案的依据）。 */
const CONTENT_REQUIREMENTS: Record<ParamContentType, { label: string; capabilities: LlmCapability[]; temperature: number; maxOutputTokens: number }> = {
  'technical-doc': { label: '技术文档', capabilities: ['structured-output'], temperature: 0.3, maxOutputTokens: 4096 },
  table: { label: '表格', capabilities: ['structured-output'], temperature: 0.2, maxOutputTokens: 4096 },
  code: { label: '代码', capabilities: ['structured-output'], temperature: 0.2, maxOutputTokens: 4096 },
  formula: { label: '公式', capabilities: ['structured-output'], temperature: 0.2, maxOutputTokens: 4096 },
  'long-form': { label: '长文', capabilities: [], temperature: 0.7, maxOutputTokens: 8192 },
  general: { label: '通用', capabilities: [], temperature: 0.7, maxOutputTokens: 4096 },
};

export const PARAM_OVERRIDABLE_FIELDS = ['temperature', 'maxOutputTokens', 'numCtx'] as const;
export type ParamOverrideField = (typeof PARAM_OVERRIDABLE_FIELDS)[number];

export type ParamOverride = { field: ParamOverrideField; value: number };
export type AppliedOverride = { field: ParamOverrideField; from: number | null; to: number; source: 'user' };

export type RecommendConstraints = {
  /** 限定 provider（其余 provider 的候选以 provider_excluded 落选并给出理由）。 */
  providerId?: string;
  /** 额外硬性能力要求（叠加在内容类型要求之上）。 */
  requireCapabilities?: LlmCapability[];
  /** 首选模型：`model` 或 `providerId:model`；缺省为配置默认模型。 */
  preferredModel?: string;
};

export type RecommendInput = {
  contentType: ParamContentType;
  /** 用途阶段（storyboard/voice/…），仅进文案与记录，不参与判定。 */
  stage?: string;
  /** 费用预估的 token 假设（默认 2048 入 / 4096 出，与 #347 占位上限同基准）。 */
  estimatedTokenIn?: number;
  estimatedTokenOut?: number;
  constraints?: RecommendConstraints;
  overrides?: ParamOverride[];
};

/** 预算快照（路由层从 #347 readBudgetView 取；null = 不做预算判定）。 */
export type BudgetSnapshot = { limitUsd: number | null; remainingUsd: number | null; currency: string } | null;

// ────────────────────────────── 错误 ──────────────────────────────

export class ParamInputError extends Error {
  readonly status = 400;
  readonly code: string;
  readonly details?: Record<string, unknown>;
  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'ParamInputError';
    this.code = code;
    if (details) this.details = details;
  }
}

// ────────────────────────────── 模型元数据 ──────────────────────────────

export type ParamPricing = {
  /** 与 #347 同口径：actual（本端无上游账单注入，恒不出现）| estimated | unknown。 */
  basis: 'estimated' | 'unknown';
  /** USD / 1M tokens；unknown 时严格 null（禁止 0 充当未知）。 */
  inputUsdPerM: number | null;
  outputUsdPerM: number | null;
  note: string;
};

export type ModelMetadata = {
  providerId: string;
  providerType: string;
  model: string;
  displayName: string;
  isDefault: boolean;
  isLocal: boolean;
  capabilities: LlmCapability[];
  /** Provider 声明的上下文窗口（numCtx）；未声明 → null（unknown，不编造）。 */
  contextLength: number | null;
  pricing: ParamPricing;
};

/**
 * 单模型计价探测：用 priceCall 分别取 1M 入 / 1M 出的判定，
 * 本机规则、单价表、unknown 三条路径全部走 #347 的唯一口径。
 */
function modelPricing(provider: string, model: string): ParamPricing {
  const input = priceCall({ provider, model, tokenIn: 1_000_000, tokenOut: 0 });
  const output = priceCall({ provider, model, tokenIn: 0, tokenOut: 1_000_000 });
  return {
    basis: input.costBasis === 'actual' ? 'estimated' : input.costBasis,
    inputUsdPerM: input.costAmount,
    outputUsdPerM: output.costAmount,
    note: input.costNote,
  };
}

export function listModelMetadata(config: LlmConfig): ModelMetadata[] {
  const rows: ModelMetadata[] = [];
  for (const provider of config.providers) {
    for (const model of provider.models) {
      rows.push({
        providerId: provider.id,
        providerType: provider.type,
        model: model.model,
        displayName: model.displayName ?? model.model,
        isDefault: provider.id === config.defaultProviderId && model.model === config.defaultModel,
        isLocal: isLocalProvider(provider.id),
        capabilities: [...(model.capabilities ?? [])],
        contextLength: provider.numCtx ?? null,
        pricing: modelPricing(provider.id, model.model),
      });
    }
  }
  return rows;
}

// ────────────────────────────── 方案生成 ──────────────────────────────

export type PlanParams = { temperature: number; maxOutputTokens: number; numCtx: number | null };

export const REJECT_CODES = ['capability_mismatch', 'budget_exceeded', 'provider_excluded', 'out-ranked'] as const;
export type RejectCode = (typeof REJECT_CODES)[number];

export type RejectReason = { code: RejectCode; message: string };

export type PlanCandidate = {
  providerId: string;
  model: string;
  displayName: string;
  params: PlanParams;
  estimatedCost: CostVerdict;
  status: 'selected' | 'rejected';
  reasons: RejectReason[];
  rationale: string[];
};

export type PlanWarning = { code: 'cost_unknown'; message: string };

export type RecommendPlan = {
  contentType: ParamContentType;
  contentTypeLabel: string;
  stage: string | null;
  selected: PlanCandidate | null;
  /** 全量候选（含落选），落选者按被拒理由可解释。 */
  candidates: PlanCandidate[];
  fallback: { applied: boolean; from: { providerId: string; model: string } | null; reason: string | null };
  overrides: AppliedOverride[];
  budget: BudgetSnapshot;
  priceTableVersion: string;
  warnings: PlanWarning[];
};

type ResolvedCandidate = {
  providerId: string;
  model: string;
  displayName: string;
  isDefault: boolean;
  isLocal: boolean;
  providerOrder: number;
  modelOrder: number;
  capabilities: LlmCapability[];
  numCtx: number | null;
};

function resolveCandidates(config: LlmConfig): ResolvedCandidate[] {
  const rows: ResolvedCandidate[] = [];
  config.providers.forEach((provider, providerOrder) => {
    provider.models.forEach((model, modelOrder) => {
      rows.push({
        providerId: provider.id,
        model: model.model,
        displayName: model.displayName ?? model.model,
        isDefault: provider.id === config.defaultProviderId && model.model === config.defaultModel,
        isLocal: isLocalProvider(provider.id),
        providerOrder,
        modelOrder,
        capabilities: [...(model.capabilities ?? [])],
        numCtx: provider.numCtx ?? null,
      });
    });
  });
  return rows;
}

/** 解析首选引用：`model` 或 `providerId:model`；未给出时用配置默认。 */
function resolvePreferred(config: LlmConfig, constraints: RecommendConstraints | undefined): { providerId: string; model: string } {
  const raw = constraints?.preferredModel?.trim();
  if (!raw) return { providerId: config.defaultProviderId, model: config.defaultModel };
  const colon = raw.indexOf(':');
  if (colon > 0) return { providerId: raw.slice(0, colon), model: raw.slice(colon + 1) };
  // 只给模型名：在配置里找第一个声明它的 provider。
  for (const provider of config.providers) {
    if (provider.models.some(candidate => candidate.model === raw)) return { providerId: provider.id, model: raw };
  }
  // 找不到也返回默认 provider 组合，让后续校验给出 model_unavailable 类理由。
  return { providerId: config.defaultProviderId, model: raw };
}

function normalizeTokens(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return fallback;
  return Math.trunc(value);
}

function applyOverrides(
  base: PlanParams,
  overrides: ParamOverride[] | undefined,
): { params: PlanParams; applied: AppliedOverride[] } {
  const applied: AppliedOverride[] = [];
  const params: PlanParams = { ...base };
  for (const override of overrides ?? []) {
    if (!override || typeof override !== 'object') throw new ParamInputError('invalid_override', 'override 必须是 {field, value} 对象');
    const field = (override as ParamOverride).field;
    const value = (override as ParamOverride).value;
    if (!(PARAM_OVERRIDABLE_FIELDS as readonly string[]).includes(field)) {
      throw new ParamInputError('invalid_override', `override.field 只能是 ${PARAM_OVERRIDABLE_FIELDS.join('/')}`, { field });
    }
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new ParamInputError('invalid_override', `override.value 必须是数字（${field}）`, { field });
    }
    if (field === 'temperature' && (value < 0 || value > 2)) {
      throw new ParamInputError('invalid_override', 'temperature 取值范围是 0-2', { field, value });
    }
    if (field === 'maxOutputTokens' && (!Number.isInteger(value) || value < 1 || value > 65536)) {
      throw new ParamInputError('invalid_override', 'maxOutputTokens 必须是 1-65536 的整数', { field, value });
    }
    if (field === 'numCtx' && (!Number.isInteger(value) || value < 1)) {
      throw new ParamInputError('invalid_override', 'numCtx 必须是正整数', { field, value });
    }
    const from = params[field];
    if (from === value) continue; // 与默认一致不算覆盖，不产生记录
    params[field] = value;
    applied.push({ field, from, to: value, source: 'user' });
  }
  return { params, applied };
}

function validateOverridesShape(overrides: unknown): ParamOverride[] {
  if (overrides === undefined || overrides === null) return [];
  if (!Array.isArray(overrides)) throw new ParamInputError('invalid_override', 'overrides 必须是数组');
  return overrides as ParamOverride[];
}

/**
 * 方案生成：内容类型 + 预算 + 约束 → 有序候选（含被拒理由），首选不可用时按序降级。
 * 纯计算；不发起任何模型调用（read 档语义由这里保证）。
 */
export function recommendPlan(input: RecommendInput, config: LlmConfig, budget: BudgetSnapshot): RecommendPlan {
  if (!isParamContentType(input?.contentType)) {
    throw new ParamInputError('invalid_content_type', `contentType 只能是 ${PARAM_CONTENT_TYPES.join('/')}`, { contentType: input?.contentType });
  }
  const requirements = CONTENT_REQUIREMENTS[input.contentType];
  const overrides = validateOverridesShape(input.overrides);
  const required: LlmCapability[] = [...requirements.capabilities, ...(input.constraints?.requireCapabilities ?? [])];
  const tokenIn = normalizeTokens(input.estimatedTokenIn, 2048);
  const tokenOut = normalizeTokens(input.estimatedTokenOut, 4096);
  const preferred = resolvePreferred(config, input.constraints);
  const warnings: PlanWarning[] = [];

  const evaluated: PlanCandidate[] = [];
  for (const row of resolveCandidates(config)) {
    const reasons: RejectReason[] = [];
    const rationale: string[] = [row.isDefault ? '配置默认模型' : '备选模型'];

    if (input.constraints?.providerId && row.providerId !== input.constraints.providerId) {
      reasons.push({ code: 'provider_excluded', message: `限定 provider=${input.constraints.providerId}，该候选属于 ${row.providerId}` });
    }

    const missing = required.filter(capability => !row.capabilities.includes(capability));
    if (missing.length > 0) {
      reasons.push({ code: 'capability_mismatch', message: `缺少能力 ${missing.join('、')}（${requirements.label}需要 ${required.join('、')}）` });
    } else if (required.length > 0) {
      rationale.push(`具备 ${required.join('、')} 能力`);
    }

    const estimatedCost = priceCall({ provider: row.providerId, model: row.model, tokenIn, tokenOut });
    const amount = estimatedCost.costAmount;
    if (amount === null || estimatedCost.costBasis === 'unknown') {
      // unknown 不冒充 0：不静默放行也不静默拒绝——进 warnings 明示「无法保证不超预算」。
      warnings.push({ code: 'cost_unknown', message: `${row.providerId}/${row.model} 无计价数据（${estimatedCost.costNote}），预算判定对其不成立` });
      rationale.push('计价 unknown（无单价条目且非本机），无法预估费用');
    } else if (amount === 0) {
      rationale.push('本机推理，预估 $0.0000（#347 有据 0）');
    } else {
      rationale.push(`预估 $${amount.toFixed(6)}（${estimatedCost.costNote}）`);
      if (budget?.remainingUsd !== null && budget?.remainingUsd !== undefined) {
        if (amount > budget.remainingUsd) {
          reasons.push({
            code: 'budget_exceeded',
            message: `预估 $${amount.toFixed(6)} 超过剩余额度 $${budget.remainingUsd.toFixed(4)} ${budget.currency}`,
          });
        } else {
          rationale.push(`预估 ≤ 剩余额度 $${budget.remainingUsd.toFixed(4)} ${budget.currency}`);
        }
      }
    }

    evaluated.push({
      providerId: row.providerId,
      model: row.model,
      displayName: row.displayName,
      params: { temperature: requirements.temperature, maxOutputTokens: requirements.maxOutputTokens, numCtx: row.numCtx },
      estimatedCost,
      status: reasons.length > 0 ? 'rejected' : 'selected', // 暂态：selected = 通过筛选
      reasons,
      rationale,
    });
  }

  // 排序：默认 > 本机（零成本优先）> 配置声明顺序；确定性，不引入随机。
  const rows = resolveCandidates(config);
  const rank = new Map(rows.map((row, index) => [`${row.providerId}:${row.model}`, index]));
  const passing = evaluated.filter(candidate => candidate.status === 'selected');
  passing.sort((a, b) => {
    const ia = rank.get(`${a.providerId}:${a.model}`) ?? Number.MAX_SAFE_INTEGER;
    const ib = rank.get(`${b.providerId}:${b.model}`) ?? Number.MAX_SAFE_INTEGER;
    const ra = rows[ia];
    const rb = rows[ib];
    return (Number(rb.isDefault) - Number(ra.isDefault))
      || (Number(rb.isLocal) - Number(ra.isLocal))
      || (ia - ib);
  });

  const selected = passing[0] ?? null;
  const fallback = { applied: false, from: null, reason: null } as RecommendPlan['fallback'];
  if (selected && (selected.providerId !== preferred.providerId || selected.model !== preferred.model)) {
    const preferredCandidate = evaluated.find(candidate => candidate.providerId === preferred.providerId && candidate.model === preferred.model);
    fallback.applied = true;
    fallback.from = preferred;
    fallback.reason = preferredCandidate && preferredCandidate.reasons.length > 0
      ? preferredCandidate.reasons.map(reason => reason.message).join('；')
      : '首选模型通过筛选但排序在其他候选之后（默认/本机优先规则）';
  }

  // 用户覆盖：作用于选定方案，逐条记录 from→to（不静默替换）。
  let appliedOverrides: AppliedOverride[] = [];
  if (selected) {
    const result = applyOverrides(selected.params, overrides);
    selected.params = result.params;
    appliedOverrides = result.applied;
  } else if (overrides.length > 0) {
    // 无选定方案时覆盖无处生效——如实报错，而不是悄悄丢弃。
    throw new ParamInputError('invalid_override', '没有任何候选通过筛选，override 无法生效（请先解决被拒理由）', {
      rejections: evaluated.map(candidate => ({ providerId: candidate.providerId, model: candidate.model, reasons: candidate.reasons })),
    });
  }

  // 落选的通过者如实标注「排序落选」，避免 status 语义含混。
  for (const candidate of evaluated) {
    if (candidate !== selected && candidate.status === 'selected') {
      candidate.status = 'rejected';
      candidate.reasons.push({ code: 'out-ranked', message: '通过筛选但排序未被选中（默认/本机/声明顺序更优先的候选在前）' });
    }
  }
  if (selected) selected.status = 'selected';

  return {
    contentType: input.contentType,
    contentTypeLabel: requirements.label,
    stage: typeof input.stage === 'string' && input.stage ? input.stage : null,
    selected,
    candidates: evaluated,
    fallback,
    overrides: appliedOverrides,
    budget,
    priceTableVersion: PRICE_TABLE_VERSION,
    warnings,
  };
}

// ────────────────────────────── 执行前校验 ──────────────────────────────

export type ValidateInput = {
  providerId?: string;
  model: string;
  params?: { temperature?: number; maxOutputTokens?: number; numCtx?: number };
  contentType?: ParamContentType;
  estimatedTokenIn?: number;
  estimatedTokenOut?: number;
};

export type ValidationIssue = { code: string; field: string; message: string };

export type ParamValidation = {
  ok: boolean;
  errors: ValidationIssue[];
  warnings: ValidationIssue[];
  /** 命中的模型引用（未命中为 null）。 */
  resolved: { providerId: string; model: string } | null;
  estimatedCost: CostVerdict | null;
  priceTableVersion: string;
};

const PARAM_RANGES: Record<ParamOverrideField, { min: number; max: number; integer?: boolean }> = {
  temperature: { min: 0, max: 2 },
  maxOutputTokens: { min: 1, max: 65536, integer: true },
  numCtx: { min: 1, max: 1_048_576, integer: true },
};

/**
 * 执行前校验（纯计算，不发起模型调用——read 档语义）：
 * 模型可用性（配置声明内）+ 参数合法性（范围/整数）+ 预算（预估 vs 剩余额度）。
 * unknown 计价不判预算（进 warnings 明示），本地 estimated 0 天然通过。
 */
export function validateParams(input: ValidateInput, config: LlmConfig, budget: BudgetSnapshot): ParamValidation {
  const errors: ValidationIssue[] = [];
  const warnings: ValidationIssue[] = [];

  if (!input || typeof input.model !== 'string' || !input.model.trim()) {
    throw new ParamInputError('invalid_request', 'model 必填（字符串）');
  }
  if (input.contentType !== undefined && !isParamContentType(input.contentType)) {
    throw new ParamInputError('invalid_content_type', `contentType 只能是 ${PARAM_CONTENT_TYPES.join('/')}`, { contentType: input.contentType });
  }

  // 模型可用性：只认配置声明（不探测网络——纯计算）。
  let resolved: { providerId: string; model: string } | null = null;
  const modelRef = input.model.trim();
  for (const provider of config.providers) {
    if (input.providerId && provider.id !== input.providerId) continue;
    if (provider.models.some(candidate => candidate.model === modelRef)) {
      resolved = { providerId: provider.id, model: modelRef };
      break;
    }
  }
  if (!resolved) {
    errors.push({
      code: 'model_unavailable',
      field: 'model',
      message: input.providerId
        ? `Provider「${input.providerId}」未声明模型「${modelRef}」（可用性以配置为准，不发起探测）`
        : `没有任何 Provider 声明模型「${modelRef}」（可用性以配置为准，不发起探测）`,
    });
  }

  // 参数合法性。
  const params = input.params ?? {};
  for (const field of PARAM_OVERRIDABLE_FIELDS) {
    const value = params[field];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      errors.push({ code: 'param_out_of_range', field, message: `${field} 必须是数字` });
      continue;
    }
    const range = PARAM_RANGES[field];
    if (range.integer && !Number.isInteger(value)) {
      errors.push({ code: 'param_out_of_range', field, message: `${field} 必须是整数（当前 ${value}）` });
      continue;
    }
    if (value < range.min || value > range.max) {
      errors.push({ code: 'param_out_of_range', field, message: `${field} 取值范围是 ${range.min}-${range.max}（当前 ${value}）` });
    }
  }

  // 预算：按 token 假设预估费用 vs 剩余额度。
  let estimatedCost: CostVerdict | null = null;
  if (resolved) {
    const tokenIn = normalizeTokens(input.estimatedTokenIn, 2048);
    const tokenOut = normalizeTokens(input.estimatedTokenOut, 4096);
    estimatedCost = priceCall({ provider: resolved.providerId, model: resolved.model, tokenIn, tokenOut });
    if (estimatedCost.costBasis === 'unknown') {
      warnings.push({ code: 'cost_unknown', field: 'estimatedCost', message: `${estimatedCost.costNote}，无法保证不超预算（unknown 不折 0）` });
    } else if (
      typeof budget?.remainingUsd === 'number'
      && typeof estimatedCost.costAmount === 'number'
      && estimatedCost.costAmount > budget.remainingUsd
    ) {
      errors.push({
        code: 'budget_exceeded',
        field: 'estimatedCost',
        message: `预估 $${estimatedCost.costAmount.toFixed(6)} 超过剩余额度 $${budget.remainingUsd.toFixed(4)} ${budget.currency}`,
      });
    }
  }

  // 能力提示（非阻断）：内容类型要求的能力缺失只警告，由推荐器负责硬拦截。
  if (resolved && input.contentType) {
    const required = CONTENT_REQUIREMENTS[input.contentType].capabilities;
    const provider = config.providers.find(candidate => candidate.id === resolved!.providerId);
    const definition = provider?.models.find(candidate => candidate.model === resolved!.model);
    const missing = required.filter(capability => !(definition?.capabilities ?? []).includes(capability));
    if (missing.length > 0) {
      warnings.push({ code: 'capability_missing', field: 'model', message: `模型缺少 ${CONTENT_REQUIREMENTS[input.contentType].label} 所需能力：${missing.join('、')}` });
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    resolved,
    estimatedCost,
    priceTableVersion: PRICE_TABLE_VERSION,
  };
}
