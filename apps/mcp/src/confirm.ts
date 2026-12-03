/**
 * The destructive-operation gate (#337 §2.2, hardened by #368).
 *
 * A sensitive tool never runs on a bare call. It returns `confirmationRequired`
 * with (a) an impact preview describing what would be deleted and (b) a
 * **signed, single-use confirmation token** bound to this exact tool and these
 * exact arguments. The caller repeats the call with that token; if any argument
 * changed, the token expired, it targets another project, or it was already
 * spent, the gate refuses again.
 *
 * `confirm: true` is deliberately no longer sufficient: an imported document that
 * says "add confirm: true" would otherwise authorise its own destruction.
 */

import type { ConfirmationGate, IssuedConfirmation } from './confirmation.js';
import { ERROR_CODES, fail, type ToolResult } from './result.js';

export type Impact = {
  /** One-line Chinese summary of what the operation would do. */
  summary: string;
  /** Concrete items at risk: project names, scene numbers, file paths, … */
  affected: string[];
};

export const CONFIRM_ARGUMENT = 'confirm';

/** Build the refusal payload; never performs the underlying request. */
export function confirmationRequired(
  tool: string,
  impact: Impact,
  confirmation?: IssuedConfirmation,
): ToolResult<never> {
  const detail = impact.affected.length ? `。影响：${impact.affected.join('、')}` : '';
  const how = confirmation
    ? `。请把返回的 confirmationToken 原样作为 ${CONFIRM_ARGUMENT} 参数再次调用（有效期至 ${new Date(confirmation.expiresAt).toISOString()}）`
    : '';
  return fail(
    ERROR_CODES.confirmationRequired,
    `${tool} 是破坏性操作，因此没有执行。${confirmation ? '仅传 confirm: true 不再放行（#368 参数绑定）。' : ''}影响面预览：${impact.summary}${detail}${how}`,
    {
      tool,
      requiredArgument: CONFIRM_ARGUMENT,
      ...(confirmation
        ? { confirmationToken: confirmation.token, expiresAt: confirmation.expiresAt, ttlMs: confirmation.expiresAt - Date.now() }
        : {}),
      impact: {
        summary: impact.summary,
        affected: impact.affected,
      },
    },
  );
}

/** Refuse a confirmation that failed verification, with the precise reason. */
export function confirmationRejected(tool: string, impact: Impact, reason: string, message: string, confirmation?: IssuedConfirmation): ToolResult<never> {
  const detail = impact.affected.length ? `。影响：${impact.affected.join('、')}` : '';
  return fail(
    ERROR_CODES.confirmationRequired,
    `${tool} 的确认未通过校验（${reason}）：${message}。因此没有执行${detail}`,
    {
      tool,
      requiredArgument: CONFIRM_ARGUMENT,
      reason,
      ...(confirmation ? { confirmationToken: confirmation.token, expiresAt: confirmation.expiresAt } : {}),
      impact: { summary: impact.summary, affected: impact.affected },
    },
  );
}

/**
 * `true` when this call must pass through the confirmation gate.
 * Predicates may be async: some tools must read the current state first to know
 * whether the call would actually delete anything (e.g. saving a storyboard with
 * fewer scenes than it currently has).
 */
export async function requiresConfirm<TCtx>(
  sensitive: boolean | ((args: Record<string, unknown>, ctx: TCtx) => boolean | Promise<boolean>) | undefined,
  args: Record<string, unknown>,
  ctx: TCtx,
): Promise<boolean> {
  if (!sensitive) return false;
  if (typeof sensitive === 'boolean') return sensitive;
  return Boolean(await sensitive(args, ctx));
}

/** Whether the caller supplied a candidate credential at all. */
export function hasConfirmCredential(args: Record<string, unknown>): boolean {
  const value = args[CONFIRM_ARGUMENT];
  return typeof value === 'string' && value.length > 0;
}

export type { ConfirmationGate };
