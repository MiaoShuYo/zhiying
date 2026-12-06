/**
 * Shared fakes for the MCP test suite: a recording `fetch` and a ToolContext built
 * from it, so tests can assert exactly which upstream requests a tool made.
 */

import { ApiClient, type FetchLike } from '../src/api.js';
import { ConfirmationGate, type ConfirmationGateOptions } from '../src/confirmation.js';
import { hashToken, TokenRegistry, type TokenRecord } from '../src/token-registry.js';
import type { PermissionTier } from '../src/permissions.js';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { ToolContext } from '../src/registry.js';

/**
 * A registry pointing at a path that does not exist, so unit tests run in the
 * legacy (V1.9.3) mode: startup token ⇒ readwrite, no revocation file to consult.
 */
export function absentRegistry(): TokenRegistry {
  return new TokenRegistry(join(tmpdir(), `m2v-mcp-absent-${process.pid}-${Math.random().toString(36).slice(2)}.json`));
}

/**
 * A real registry file granting one token the given rights — used to exercise the
 * tier/scope/revocation paths without touching the developer's settings.
 */
export function registryWithToken(token: string, overrides: Partial<TokenRecord> = {}): TokenRegistry {
  const dir = mkdtempSync(join(tmpdir(), 'm2v-tokens-'));
  const path = join(dir, 'mcp-tokens.json');
  const record: TokenRecord = {
    id: 'tk_test',
    name: 'test',
    sha256: hashToken(token),
    tier: 'readwrite',
    clientId: '',
    createdAt: new Date().toISOString(),
    expiresAt: null,
    revokedAt: null,
    ...overrides,
  };
  writeFileSync(path, `${JSON.stringify({ version: 1, tokens: [record] }, null, 2)}\n`, 'utf8');
  return new TokenRegistry(path);
}

export type RecordedCall = { url: string; method: string; body: string | null; form: FormData | null; headers: Record<string, string> };

export type Recorder = {
  calls: RecordedCall[];
  fetchImpl: FetchLike;
};

/** Answer every request with the same JSON payload (or run `respond` for control). */
export function recordingFetch(respond: (call: RecordedCall) => Response = () => json({})) : Recorder {
  const calls: RecordedCall[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    const body = typeof init?.body === 'string' ? init.body : null;
    const form = init?.body instanceof FormData ? init.body : null;
    const call: RecordedCall = {
      url: String(url),
      method: init?.method ?? 'GET',
      body,
      form,
      headers: (init?.headers as Record<string, string>) ?? {},
    };
    calls.push(call);
    return respond(call);
  };
  return { calls, fetchImpl };
}

export function json(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });
}

export function context(
  recorder: Recorder,
  token = 'test-token',
  timeoutMs = 5_000,
  gate: ConfirmationGate = new ConfirmationGate(token),
  tokens: TokenRegistry = absentRegistry(),
): ToolContext {
  return {
    api: new ApiClient('http://127.0.0.1:3000', timeoutMs, token, recorder.fetchImpl),
    confirmation: gate,
    tokens,
  };
}

/** Every URL path seen so far, without query string — handy for assertions. */
export function paths(recorder: Recorder): string[] {
  return recorder.calls.map(call => new URL(call.url).pathname);
}
