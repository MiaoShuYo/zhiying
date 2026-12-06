/**
 * The one response shape every tool returns (#337 §2.2).
 *
 *   { ok: true,  data }
 *   { ok: false, error: { code, message, details? } }
 *
 * `message` is always human-readable Chinese, and callers pass it through
 * `redactToken` before it leaves the process, so a token can never surface.
 */

export type ToolError = {
  code: string;
  message: string;
  details?: Record<string, unknown>;
};

export type ToolSuccess<T = unknown> = { ok: true; data: T };
export type ToolFailure = { ok: false; error: ToolError };
export type ToolResult<T = unknown> = ToolSuccess<T> | ToolFailure;

export function ok<T>(data: T): ToolSuccess<T> {
  return { ok: true, data };
}

export function fail(code: string, message: string, details?: Record<string, unknown>): ToolFailure {
  return { ok: false, error: details ? { code, message, details } : { code, message } };
}

/** Stable error codes used across the tool surface. */
export const ERROR_CODES = {
  /** Destructive call arrived without `confirm: true`. */
  confirmationRequired: 'confirmationRequired',
  /** The request token did not match the one captured at startup. */
  unauthorized: 'unauthorized',
  /** Token is valid but its tier/resource scope does not allow this call (#455). */
  forbidden: 'forbidden',
  /** Client sent a malformed/missing argument. */
  invalidArguments: 'invalid_arguments',
  /** The web service could not be reached at all. */
  serviceUnavailable: 'service_unavailable',
  /** The request exceeded the configured timeout. */
  timeout: 'timeout',
  /** The web service answered with a non-2xx status. */
  httpError: 'http_error',
  /** The MCP server itself failed while handling an otherwise valid call. */
  internalError: 'internal_error',
  /** The recomputed plan fingerprint no longer matches the confirmed one (#370). */
  planStale: 'plan_stale',
  /** The confirmed plan's expiresAt has passed (#370). */
  planExpired: 'plan_expired',
  /** The recomputed plan carries blocking diagnostics errors (#370). */
  planHasErrors: 'plan_has_errors',
} as const;

/**
 * Turn an unknown thrown value into a safe `{ code, message }` pair.
 * Stack traces and raw internals are deliberately dropped.
 */
export function toFailure(error: unknown, fallbackCode = ERROR_CODES.internalError, fallbackMessage = '处理请求时发生内部错误'): ToolFailure {
  if (error instanceof Error && error.message) return fail(fallbackCode, error.message);
  return fail(fallbackCode, fallbackMessage);
}
