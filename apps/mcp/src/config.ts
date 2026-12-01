/**
 * MCP server configuration (#337 §2.2).
 *
 * The server is a thin adapter: it never talks to SQLite or the web lib, it only
 * calls the REST API on `ZHIYING_API_BASE`. The access token is the one secret it
 * owns, and it is read once at startup.
 */

export const TOKEN_ENV = 'ZHIYING_MCP_TOKEN';
export const API_BASE_ENV = 'ZHIYING_API_BASE';

/** Default host of the Next web service, which also hosts every business API. */
export const DEFAULT_API_BASE = 'http://127.0.0.1:3000';

/** Per-request budget. Generous because renders and voice jobs are long-running. */
export const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * Default budget for tools whose upstream call is synchronous and slow
 * (voice synthesis, scene regeneration, OCR, render preflight, backup restore…).
 *
 * Floor required by the contract: ≥600s. The web service's own limits are far
 * higher — `PYTHON_SYNTHESIS_IDLE_TIMEOUT_MS` is 2h of socket silence and
 * `/align` allows 20 minutes — so a short client-side abort would kill a call the
 * server is still happily working on and leave a half-finished job behind.
 */
export const LONG_TIMEOUT_MS = 600_000;

/** Upper bound for a per-call `timeoutMs` override; matches the 2h synthesis idle limit. */
export const MAX_TIMEOUT_MS = 2 * 60 * 60 * 1000;

/**
 * Decide the timeout for one call.
 *
 * Precedence: explicit per-call `timeoutMs` → the tool's own default (long tools
 * set `LONG_TIMEOUT_MS`) → the server-wide default. The explicit value is clamped
 * to `[1000, MAX_TIMEOUT_MS]`; anything non-numeric falls through instead of
 * silently producing a 0ms abort.
 */
export function resolveTimeoutMs(
  requested: unknown,
  toolDefault: number | undefined,
  fallback: number = DEFAULT_TIMEOUT_MS,
): number {
  if (typeof requested === 'number' && Number.isFinite(requested)) {
    return Math.min(MAX_TIMEOUT_MS, Math.max(1_000, Math.round(requested)));
  }
  if (typeof toolDefault === 'number' && Number.isFinite(toolDefault) && toolDefault > 0) return toolDefault;
  return fallback;
}

/** Thrown when startup cannot proceed; the entry point prints `.message` and exits. */
export class McpConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'McpConfigError';
  }
}

export type McpConfig = {
  /** Non-empty token required to start; never sent to the web API, never logged. */
  token: string;
  /** Base URL of the web service, trailing slashes removed. */
  apiBase: string;
  timeoutMs: number;
};

function readTimeout(raw: string | undefined): number {
  const value = Number(raw);
  // Only a sane explicit override is honoured; anything else falls back to the default.
  return Number.isFinite(value) && value >= 1_000 && value <= 600_000 ? Math.round(value) : DEFAULT_TIMEOUT_MS;
}

/**
 * Read and validate startup configuration.
 *
 * A missing/blank `ZHIYING_MCP_TOKEN` is fatal: the server refuses to start rather
 * than exposing an unauthenticated tool surface. `ZHIYING_API_BASE` is optional.
 */
export function readMcpConfig(env: NodeJS.ProcessEnv = process.env): McpConfig {
  const raw = env[TOKEN_ENV];
  const token = typeof raw === 'string' ? raw.trim() : '';
  if (!token) {
    throw new McpConfigError(
      `缺少必需的环境变量 ${TOKEN_ENV}（访问令牌）。MCP 服务器拒绝以空令牌启动。\n` +
        `请设置一个非空值后重新启动，例如：\n` +
        `  ${TOKEN_ENV}=change-me pnpm --filter @m2v/mcp start\n` +
        `令牌轮换方式：修改该环境变量并重启本服务器（Web API 本身不做认证，见 apps/mcp/TOOLS.md）。`,
    );
  }
  const rawBase = env[API_BASE_ENV];
  const apiBase = (typeof rawBase === 'string' && rawBase.trim() ? rawBase.trim() : DEFAULT_API_BASE).replace(/\/+$/, '');
  return { token, apiBase, timeoutMs: readTimeout(env.ZHIYING_MCP_TIMEOUT_MS) };
}

/**
 * Strip the token from any text that could reach a client or a log line.
 * Applied to every outbound error message so a token can never leak.
 */
export function redactToken(text: string, token: string): string {
  if (!token) return text;
  // Longest-first is unnecessary here (single secret), but an empty needle would
  // otherwise be interpolated infinitely by String.split/join.
  return text.split(token).join('***');
}
