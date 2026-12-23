/**
 * #341 路由服务层：把纯计算的 param-planner 接到项目与预算上。
 * 三条路径全部只读：读配置、读预算快照、纯计算——不发起模型调用、不写库。
 */
import { db } from './db';
import { readLlmConfig, LlmConfigError } from './llm/config';
import type { LlmConfig } from './llm/types';
import { NotFoundError, readBudgetView, PRICE_TABLE_VERSION } from './cost-ledger';
import {
  listModelMetadata,
  recommendPlan,
  validateParams,
  ParamInputError,
  type BudgetSnapshot,
  type RecommendInput,
  type ValidateInput,
} from './param-planner';

export { ParamInputError };

/** #341 路由错误映射：ParamInputError→400、NotFoundError→404；其余交回调用方抛出。 */
export function paramErrorResponse(error: unknown): Response | null {
  if (error instanceof ParamInputError) {
    return Response.json({ error: error.message, code: error.code, ...(error.details ? { details: error.details } : {}) }, { status: error.status });
  }
  if (error instanceof NotFoundError) return Response.json({ error: error.message, code: error.code }, { status: error.status });
  return null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

async function loadContext(projectId: string): Promise<{ config: LlmConfig; budget: BudgetSnapshot }> {
  const project = await db.project.findUnique({ where: { id: projectId }, select: { id: true } });
  if (!project) throw new NotFoundError();
  let config: LlmConfig;
  try {
    config = readLlmConfig();
  } catch (error) {
    if (error instanceof LlmConfigError) throw new ParamInputError('llm_config_invalid', `LLM 配置无效：${error.message}`);
    throw error;
  }
  const view = await readBudgetView(projectId);
  const budget: BudgetSnapshot = { limitUsd: view.limitUsd, remainingUsd: view.remainingUsd, currency: view.currency };
  return { config, budget };
}

/** GET：模型/参数元数据 + 预算快照 + 单价表版本（三态口径来自 #347）。 */
export async function paramModels(projectId: string) {
  const { config, budget } = await loadContext(projectId);
  return {
    priceTableVersion: PRICE_TABLE_VERSION,
    budget,
    warnings: config.warnings,
    models: listModelMetadata(config),
  };
}

/** POST：可解释推荐方案（含被拒理由、降级、覆盖记录）。纯计算。 */
export async function paramRecommend(projectId: string, body: unknown) {
  const record = asRecord(body);
  if (!record) throw new ParamInputError('invalid_request', '请求体必须是 JSON 对象');
  const { config, budget } = await loadContext(projectId);
  const input: RecommendInput = {
    contentType: record.contentType as RecommendInput['contentType'],
    ...(typeof record.stage === 'string' ? { stage: record.stage } : {}),
    ...(record.estimatedTokenIn !== undefined ? { estimatedTokenIn: record.estimatedTokenIn as number } : {}),
    ...(record.estimatedTokenOut !== undefined ? { estimatedTokenOut: record.estimatedTokenOut as number } : {}),
    ...(asRecord(record.constraints) ? { constraints: record.constraints as RecommendInput['constraints'] } : {}),
    ...(record.overrides !== undefined ? { overrides: record.overrides as RecommendInput['overrides'] } : {}),
  };
  return recommendPlan(input, config, budget);
}

/** POST：执行前校验（模型可用性/参数合法性/预算）。纯计算，不发起模型调用。 */
export async function paramValidate(projectId: string, body: unknown) {
  const record = asRecord(body);
  if (!record) throw new ParamInputError('invalid_request', '请求体必须是 JSON 对象');
  if (typeof record.model !== 'string' || !record.model.trim()) {
    throw new ParamInputError('invalid_request', 'model 必填（字符串）');
  }
  const { config, budget } = await loadContext(projectId);
  const params = asRecord(record.params) ?? {};
  const input: ValidateInput = {
    model: record.model,
    ...(typeof record.providerId === 'string' ? { providerId: record.providerId } : {}),
    ...(record.contentType !== undefined ? { contentType: record.contentType as ValidateInput['contentType'] } : {}),
    ...(record.estimatedTokenIn !== undefined ? { estimatedTokenIn: record.estimatedTokenIn as number } : {}),
    ...(record.estimatedTokenOut !== undefined ? { estimatedTokenOut: record.estimatedTokenOut as number } : {}),
    params: {
      ...(params.temperature !== undefined ? { temperature: params.temperature as number } : {}),
      ...(params.maxOutputTokens !== undefined ? { maxOutputTokens: params.maxOutputTokens as number } : {}),
      ...(params.numCtx !== undefined ? { numCtx: params.numCtx as number } : {}),
    },
  };
  return validateParams(input, config, budget);
}
