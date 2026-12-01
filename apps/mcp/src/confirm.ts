/**
 * The destructive-operation gate (#337 §2.2).
 *
 * A sensitive tool must not run on a bare call: it returns `confirmationRequired`
 * together with an impact preview describing what would be deleted or changed, so
 * the client can show the user exactly what it is about to confirm.
 */

import { ERROR_CODES, fail, type ToolResult } from './result.js';

export type Impact = {
  /** One-line Chinese summary of what the operation would do. */
  summary: string;
  /** Concrete items at risk: project names, scene numbers, file paths, … */
  affected: string[];
};

export const CONFIRM_ARGUMENT = 'confirm';

/** Build the refusal payload; never performs the underlying request. */
export function confirmationRequired(tool: string, impact: Impact): ToolResult<never> {
  const detail = impact.affected.length ? `。影响：${impact.affected.join('、')}` : '';
  return fail(
    ERROR_CODES.confirmationRequired,
    `${tool} 是破坏性操作，未提供 confirm: true，因此没有执行。影响面预览：${impact.summary}${detail}`,
    {
      tool,
      requiredArgument: CONFIRM_ARGUMENT,
      impact: {
        summary: impact.summary,
        affected: impact.affected,
      },
    },
  );
}

/** True when the caller explicitly opted in. Anything else (missing, false, "true") refuses. */
export function hasConfirm(args: Record<string, unknown>): boolean {
  return args[CONFIRM_ARGUMENT] === true;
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
