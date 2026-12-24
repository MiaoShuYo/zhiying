/**
 * #347 API 错误映射（契约 §4）：404 not_found / 400 invalid_budget /
 * 400 budget_not_configured / 409 budget_strategy_stop / 402 budget_exceeded /
 * 409 budget_confirmation_required。文案中文、不含任何凭证。
 */
import { BudgetActionError, BudgetExceededError, BudgetInputError, NotFoundError } from './cost-ledger';

export function costErrorResponse(error: unknown): Response | null {
  if (error instanceof NotFoundError) return Response.json({ error: error.message, code: error.code }, { status: error.status });
  if (error instanceof BudgetInputError) return Response.json({ error: error.message, code: error.code }, { status: error.status });
  if (error instanceof BudgetActionError) return Response.json({ error: error.message, code: error.code }, { status: error.status });
  if (error instanceof BudgetExceededError) return Response.json(error.toResponse(), { status: error.status });
  return null;
}
