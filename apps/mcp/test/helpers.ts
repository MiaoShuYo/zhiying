/**
 * Shared fakes for the MCP test suite: a recording `fetch` and a ToolContext built
 * from it, so tests can assert exactly which upstream requests a tool made.
 */

import { ApiClient, type FetchLike } from '../src/api.js';
import { ConfirmationGate, type ConfirmationGateOptions } from '../src/confirmation.js';
import type { ToolContext } from '../src/registry.js';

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

export function context(recorder: Recorder, token = 'test-token', timeoutMs = 5_000, gate: ConfirmationGate = new ConfirmationGate(token)): ToolContext {
  return { api: new ApiClient('http://127.0.0.1:3000', timeoutMs, token, recorder.fetchImpl), confirmation: gate };
}

/** Every URL path seen so far, without query string — handy for assertions. */
export function paths(recorder: Recorder): string[] {
  return recorder.calls.map(call => new URL(call.url).pathname);
}
