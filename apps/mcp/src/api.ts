/**
 * HTTP client for the web service (#337 §2.2).
 *
 * Every tool goes through here, so the MCP layer stays a thin adapter: no SQLite,
 * no web-lib imports, no business re-implementation. `fetch` is injectable so the
 * tests can drive it without a running server.
 *
 * The access token is deliberately NOT attached: the web API is unauthenticated by
 * design (single user, 127.0.0.1), and forwarding a secret into an API that never
 * checks it would only create another place for it to leak.
 */

import { ERROR_CODES, fail, ok, type ToolResult } from './result.js';
import { redactToken } from './config.js';

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** Header carrying the web service's execution-layer confirmation (#368). */
export const CONFIRMATION_HEADER = 'x-confirmation';

export type RequestOptions = {
  /** Values are stringified; null/undefined/empty/object entries are skipped. */
  query?: Record<string, unknown>;
  /** JSON body; mutually exclusive with `form`. */
  json?: unknown;
  /** multipart/form-data body. */
  form?: FormData;
  headers?: Record<string, string>;
  /** Per-call budget override; falls back to the client-wide default. */
  timeoutMs?: number;
};

/** How a non-2xx body exposes its message across the existing API surface. */
type ErrorBody = {
  error?: unknown;
  message?: unknown;
  code?: unknown;
  reason?: unknown;
  operation?: unknown;
};

export class ApiClient {
  private readonly fetchImpl: FetchLike;

  constructor(
    private readonly base: string,
    private readonly timeoutMs: number,
    private readonly token: string,
    fetchImpl?: FetchLike,
  ) {
    this.fetchImpl = fetchImpl ?? ((url, init) => globalThis.fetch(url, init));
  }

  /** Build an absolute URL for a route such as `/api/projects/{id}`. */
  url(path: string, query?: Record<string, unknown>): string {
    const normalised = path.startsWith('/') ? path : `/${path}`;
    const url = new URL(`${this.base}${normalised}`);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value === undefined || value === null || value === '') continue;
      if (typeof value === 'object') continue;
      url.searchParams.set(key, String(value));
    }
    return url.toString();
  }

  /**
   * One upstream call. A Web approval challenge is returned as a refusal;
   * MCP must never replay a token obtained from that challenge.
   */
  async request(method: string, path: string, options: RequestOptions = {}): Promise<ToolResult<unknown>> {
    const url = this.url(path, options.query);
    const timeoutMs = options.timeoutMs ?? this.timeoutMs;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    const headers: Record<string, string> = { ...options.headers };
    let body: BodyInit | undefined;
    if (options.form) {
      body = options.form; // FormData is re-readable, so the replay can reuse it.
    } else if (options.json !== undefined) {
      body = JSON.stringify(options.json); // Rebuilt per attempt: identical bytes both times.
      headers['content-type'] = 'application/json';
    }

    try {
      const response = await this.fetchImpl(url, { method, headers, body, signal: controller.signal, cache: 'no-store' });
      const text = await response.text().catch(() => '');
      const payload = parseBody(text);

      if (!response.ok) {
        return this.httpFailure(response.status, payload);
      }

      // Non-JSON success bodies are surfaced as text. Binary/file endpoints never
      // reach this line: they are registered urlOnly (returnsUrl/attachUrl) and
      // never issue a request at all, so no MP4/ZIP/PNG is read as UTF-8 here.
      // What is left is 204 no-content and unexpected plain-text replies.
      if (payload === null) return ok({ status: response.status, body: text });

      // Some routes answer 2xx with `{ ok: false, error, code }`. Never report those
      // as success — the wrapper's `ok` must agree with the upstream's own verdict.
      const failure = readUpstreamFailure(payload);
      if (failure) {
        return fail(ERROR_CODES.httpError, redactToken(failure.message, this.token), {
          status: response.status,
          ...(failure.code ? { serverCode: failure.code } : {}),
        });
      }

      return ok(payload);
    } catch (error) {
      return this.transportFailure(error, timeoutMs);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Non-2xx → the standard failure payload, carrying the gate's reason when present. */
  private httpFailure(status: number, payload: unknown): ToolResult<unknown> {
    const message = extractMessage(payload) ?? `本地服务返回 HTTP ${status}`;
    const body = payload as ErrorBody | null;
    return fail(ERROR_CODES.httpError, redactToken(message, this.token), {
      status,
      ...(typeof body?.code === 'string' ? { serverCode: body.code } : {}),
      ...(typeof body?.reason === 'string' ? { reason: body.reason } : {}),
      ...(typeof body?.operation === 'string' ? { operation: body.operation } : {}),
    });
  }

  private transportFailure(error: unknown, timeoutMs: number): ToolResult<unknown> {
    const name = error instanceof Error ? error.name : '';
    if (name === 'AbortError' || name === 'TimeoutError') {
      return fail(ERROR_CODES.timeout, `请求本地服务超时（超过 ${timeoutMs}ms 未响应），请稍后重试或确认服务状态`);
    }
    const detail = error instanceof Error && error.message ? redactToken(error.message, this.token) : '';
    return fail(
      ERROR_CODES.serviceUnavailable,
      `无法连接本地服务 ${this.base}，请确认 Web 服务正在运行（pnpm dev 或 headless 模式）${detail ? `。${detail}` : ''}`,
      { apiBase: this.base },
    );
  }
}

function parseBody(text: string): unknown {
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/** Pull a readable message out of the shapes the existing routes return. */
function extractMessage(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const body = payload as ErrorBody;
  if (typeof body.error === 'string' && body.error.trim()) return body.error;
  if (body.error && typeof body.error === 'object') {
    const nested = body.error as { message?: unknown };
    if (typeof nested.message === 'string' && nested.message.trim()) return nested.message;
  }
  if (typeof body.message === 'string' && body.message.trim()) return body.message;
  return null;
}

/**
 * Detect an upstream `{ ok: false }` payload returned with a 2xx status.
 * Returns the failure details, or null when the payload is not a failure.
 */
function readUpstreamFailure(payload: unknown): { message: string; code?: string } | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const body = payload as ErrorBody & { ok?: unknown };
  if (body.ok !== false) return null;
  const message = extractMessage(payload);
  const code = typeof body.code === 'string' ? body.code : undefined;
  return { message: message ?? '本地服务报告操作失败', ...(code ? { code } : {}) };
}
