/**
 * Ollama adapter: canonical request/response/usage/error mapping for the unified LLM gateway.
 * Provider-specific shape stays here; business code only sees LlmGenerateInput/LlmResult.
 */
import type { LlmAdapter, LlmFinishReason, LlmGenerateInput, LlmProviderDefinition, LlmResult, LlmUsage } from './types';
import { requestOllamaChat, type OllamaChatResult, type OllamaMetrics } from './ollama-transport';

export type OllamaAdapterDeps = { fetch?: typeof fetch };

/**
 * canonical → Ollama request body (doc §2.5). `stream` defaults to true, matching the current
 * local profile; `keep_alive`/`num_ctx` fall back to the provider definition (fed from the old
 * OLLAMA_* config by llm/config.ts).
 */
export function buildOllamaChatPayload(input: LlmGenerateInput, provider: LlmProviderDefinition, model: string): Record<string, unknown> {
  const options: Record<string, unknown> = {};
  if (input.maxOutputTokens !== undefined) options.num_predict = input.maxOutputTokens;
  const numCtx = input.options?.numCtx ?? provider.numCtx;
  if (numCtx !== undefined) options.num_ctx = numCtx;
  if (input.temperature !== undefined) options.temperature = input.temperature;
  const keepAlive = input.options?.keepAlive ?? provider.keepAlive;
  return {
    model,
    messages: input.messages.map(({ role, content }) => ({ role, content })),
    stream: provider.stream ?? true,
    ...(keepAlive === undefined ? {} : { keep_alive: keepAlive }),
    think: input.options?.think ?? false,
    ...(input.schema === undefined ? {} : { format: input.schema }),
    ...(Object.keys(options).length ? { options } : {}),
  };
}

/** Ollama `done_reason`: stop → stop, length → length, anything else/missing → unknown. */
export function mapOllamaFinishReason(doneReason?: string): LlmFinishReason {
  if (doneReason === 'stop') return 'stop';
  if (doneReason === 'length') return 'length';
  return 'unknown';
}

/** Ollama ns counters → unified usage (token counts + ms durations). */
export function mapOllamaUsage(metrics: OllamaMetrics, firstTokenMs?: number): LlmUsage {
  const usage: LlmUsage = {};
  if (metrics.prompt_eval_count !== undefined) usage.inputTokens = metrics.prompt_eval_count;
  if (metrics.prompt_eval_cached_count !== undefined) usage.cachedInputTokens = metrics.prompt_eval_cached_count;
  if (metrics.eval_count !== undefined) usage.outputTokens = metrics.eval_count;
  if (metrics.total_duration !== undefined) usage.totalDurationMs = metrics.total_duration / 1_000_000;
  if (metrics.load_duration !== undefined) usage.loadDurationMs = metrics.load_duration / 1_000_000;
  if (metrics.prompt_eval_duration !== undefined) usage.promptDurationMs = metrics.prompt_eval_duration / 1_000_000;
  if (metrics.eval_duration !== undefined) usage.generationDurationMs = metrics.eval_duration / 1_000_000;
  if (firstTokenMs !== undefined) usage.firstTokenMs = firstTokenMs;
  return usage;
}

/**
 * Maps a raw chat result to LlmResult. `parsed` is only set when the text is valid JSON; invalid
 * JSON is left to the business layer (it owns the parse/validation/fallback semantics), so this
 * never throws on non-JSON output.
 */
export function mapOllamaResult<T>(chat: OllamaChatResult, meta: { model: string; providerId: string }): LlmResult<T> {
  const text = chat.message?.content ?? '';
  let parsed: T | undefined;
  if (text.trim()) {
    try { parsed = JSON.parse(text) as T; } catch { parsed = undefined; }
  }
  return {
    text,
    ...(parsed === undefined ? {} : { parsed }),
    finishReason: mapOllamaFinishReason(chat.done_reason),
    usage: mapOllamaUsage(chat.metrics, chat.first_token_ms),
    model: meta.model,
    providerId: meta.providerId,
    latencyMs: chat.wall_ms,
  };
}

export function createOllamaAdapter(deps: OllamaAdapterDeps = {}): LlmAdapter {
  return {
    type: 'ollama',
    async generate<T = unknown>(input: LlmGenerateInput, context: { provider: LlmProviderDefinition; signal: AbortSignal }): Promise<LlmResult<T>> {
      const model = typeof input.model === 'string' ? input.model : input.model.model;
      const payload = buildOllamaChatPayload(input, context.provider, model);
      const chat = await requestOllamaChat({
        baseUrl: context.provider.baseUrl,
        payload,
        signal: context.signal,
        timeoutMs: input.timeoutMs,
        requestStartedAt: Date.now(),
        ...(deps.fetch ? { fetch: deps.fetch } : {}),
      });
      return mapOllamaResult<T>(chat, { model, providerId: context.provider.id });
    },
  };
}
