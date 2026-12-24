/**
 * Ollama HTTP transport: request/stream reading, HTTP error 校验, metrics 与遥测。
 *
 * 供应商 HTTP 细节只允许出现在 lib/llm/**（见 doc/V1.9.1_issues.md §2.6）。pipeline.ts 通过
 * re-export 继续暴露旧符号，保证既有测试与 benchmark 脚本无需改动。
 */
import { readLocalLlmConfig, withLocalLlmSlot } from '../local-llm-config';
import type { LocalLlmConfig } from '../local-llm-config';
import { SECRET_FIELD } from '../audit';

export type OllamaMetrics = {
  total_duration?: number;
  load_duration?: number;
  prompt_eval_count?: number;
  prompt_eval_cached_count?: number;
  prompt_eval_duration?: number;
  eval_count?: number;
  eval_duration?: number;
};

export type OllamaChatResult = { message?: { content?: string }; done_reason?: string; metrics: OllamaMetrics; first_token_ms?: number; wall_ms: number };

export type OllamaMetricRates = { load_ms?: number; prompt_tokens_per_second?: number; decode_tokens_per_second?: number };

export type OllamaTelemetrySummary = {
  requests: number;
  retries: number;
  promptTokens: number;
  cachedPromptTokens: number;
  decodeTokens: number;
  promptDurationNs: number;
  decodeDurationNs: number;
  ollamaDurationNs: number;
  modelLoadCount: number;
  fallbackScenes: number;
  firstTokenTotalMs: number;
  firstTokenSamples: number;
};

export class OllamaHttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'OllamaHttpError';
  }
}

/** `key: value` / `key=value`（含带引号与 `Bearer xxx` 复合值）——键名按共享 SECRET_FIELD 判定。 */
const SECRET_KV_PATTERN = /(["']?)([A-Za-z][A-Za-z0-9_.-]*)\1(\s*[:=]\s*)(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,;&)}\]]+(?:[ \t]+[^\s,;&)}\]]+)*)/g;
const AUTH_SCHEME_PATTERN = /\b(Bearer|Basic)([ \t]+)[A-Za-z0-9._\-+/=]{4,}/gi;

/**
 * #347 C06：上游错误正文先脱敏、再截断——401 等错误消息不得回显 api_key/token/secret 值
 * 或原始 Authorization 头。键名判定复用审计日志同一份 SECRET_FIELD（不写第二份口径）。
 */
export function redactUpstreamErrorDetail(text: string): string {
  const withSecrets = text.replace(SECRET_KV_PATTERN, (match, quote: string, key: string, separator: string) =>
    SECRET_FIELD.test(key) ? `${quote}${key}${quote}${separator}[已脱敏]` : match);
  return withSecrets.replace(AUTH_SCHEME_PATTERN, (_match, scheme: string, space: string) => `${scheme}${space}[已脱敏]`);
}

function optionalMetric(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export async function requireOllamaResponseOk(response: Response): Promise<Response> {
  if (response.ok) return response;
  // #347 C06：截断前先脱敏（顺序不可反，否则密钥前 1000 字外的部分仍可能漏出）。
  const detail = redactUpstreamErrorDetail(await response.text()).slice(0, 1000);
  throw new OllamaHttpError(response.status, `Ollama 请求失败 (${response.status})${detail ? `：${detail}` : ''}`);
}

/**
 * Reads either an NDJSON stream (`stream: true`, the default) or a single JSON body
 * (`stream: false`). Chunk/line boundaries are handled by buffering; metrics from the final
 * chunk are collected, older servers that send none still succeed.
 */
export async function readOllamaChatResponse(response: Response, requestStartedAt = Date.now()): Promise<OllamaChatResult> {
  if (!response.body) throw new Error('Ollama 没有返回响应内容');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let content = '';
  let doneReason = '';
  let firstTokenAt: number | undefined;
  const metrics: OllamaMetrics = {};
  const consumeLine = (line: string) => {
    const trimmed = line.trim();
    const payload = trimmed.startsWith('data:') ? trimmed.slice(5).trim() : trimmed;
    if (!payload.startsWith('{')) return;
    if (!payload || payload === '[DONE]') return;
    const chunk = JSON.parse(payload) as { message?: { content?: string }; done_reason?: string } & Record<string, unknown>;
    if (typeof chunk.message?.content === 'string') {
      if (chunk.message.content && firstTokenAt === undefined) firstTokenAt = Date.now();
      content += chunk.message.content;
    }
    if (typeof chunk.done_reason === 'string') doneReason = chunk.done_reason;
    for (const key of ['total_duration', 'load_duration', 'prompt_eval_count', 'prompt_eval_cached_count', 'prompt_eval_duration', 'eval_count', 'eval_duration'] as const) {
      const value = optionalMetric(chunk[key]);
      if (value !== undefined) metrics[key] = value;
    }
  };
  try {
    while (true) {
      const { done, value } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      let newline = buffer.indexOf('\n');
      while (newline >= 0) {
        consumeLine(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf('\n');
      }
      if (done) break;
    }
    if (buffer.trim()) consumeLine(buffer);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`读取 Ollama 流式响应失败：${detail}`);
  } finally {
    reader.releaseLock();
  }
  return {
    message: { content }, done_reason: doneReason, metrics,
    ...(firstTokenAt === undefined ? {} : { first_token_ms: Math.max(0, firstTokenAt - requestStartedAt) }),
    wall_ms: Math.max(0, Date.now() - requestStartedAt),
  };
}

export function deriveOllamaMetricRates(metrics: OllamaMetrics): OllamaMetricRates {
  const rates: OllamaMetricRates = {};
  if (metrics.load_duration !== undefined) rates.load_ms = metrics.load_duration / 1_000_000;
  const cached = metrics.prompt_eval_cached_count ?? 0;
  const promptTokens = Math.max(0, (metrics.prompt_eval_count ?? 0) - cached);
  if ((metrics.prompt_eval_duration ?? 0) > 0) rates.prompt_tokens_per_second = promptTokens / (metrics.prompt_eval_duration! / 1_000_000_000);
  if ((metrics.eval_duration ?? 0) > 0) rates.decode_tokens_per_second = (metrics.eval_count ?? 0) / (metrics.eval_duration! / 1_000_000_000);
  return rates;
}

export function createOllamaTelemetrySummary(): OllamaTelemetrySummary {
  return { requests: 0, retries: 0, promptTokens: 0, cachedPromptTokens: 0, decodeTokens: 0, promptDurationNs: 0, decodeDurationNs: 0, ollamaDurationNs: 0, modelLoadCount: 0, fallbackScenes: 0, firstTokenTotalMs: 0, firstTokenSamples: 0 };
}

export function recordOllamaMetrics(summary: OllamaTelemetrySummary, metrics: OllamaMetrics, firstTokenMs?: number): void {
  summary.requests += 1;
  summary.promptTokens += metrics.prompt_eval_count ?? 0;
  summary.cachedPromptTokens += metrics.prompt_eval_cached_count ?? 0;
  summary.decodeTokens += metrics.eval_count ?? 0;
  summary.promptDurationNs += metrics.prompt_eval_duration ?? 0;
  summary.decodeDurationNs += metrics.eval_duration ?? 0;
  summary.ollamaDurationNs += metrics.total_duration ?? 0;
  if ((metrics.load_duration ?? 0) > 0) summary.modelLoadCount += 1;
  if (firstTokenMs !== undefined) {
    summary.firstTokenTotalMs += firstTokenMs;
    summary.firstTokenSamples += 1;
  }
}

export function logOllamaMetricLine(input: {
  kind: 'storyboard' | 'storyboard-preserve' | 'regenerate';
  model: string;
  metrics: OllamaMetrics;
  firstTokenMs?: number;
  doneReason?: string;
  wallMs: number;
  batch?: number;
  chapters?: number;
  sceneId?: string;
  promptChars?: number;
  sourceStrategy?: string;
  log?: (line: string) => void;
}): void {
  const { metrics } = input;
  const rates = deriveOllamaMetricRates(metrics);
  const fields = [
    `model=${input.model}`,
    ...(input.batch === undefined ? [] : [`batch=${input.batch}`]),
    ...(input.chapters === undefined ? [] : [`chapters=${input.chapters}`]),
    ...(input.sceneId ? [`scene=${input.sceneId}`] : []),
    ...(input.sourceStrategy ? [`source_strategy=${input.sourceStrategy}`] : []),
    ...(input.promptChars === undefined ? [] : [`prompt_chars=${input.promptChars}`]),
    `first_token_ms=${input.firstTokenMs ?? 'n/a'}`,
    `prompt=${metrics.prompt_eval_count ?? 'n/a'} tokens`,
    `prompt_cached=${metrics.prompt_eval_cached_count ?? 'n/a'} tokens`,
    `prompt_eval_ms=${metrics.prompt_eval_duration === undefined ? 'n/a' : (metrics.prompt_eval_duration / 1_000_000).toFixed(1)}`,
    `prompt_tok_s=${rates.prompt_tokens_per_second === undefined ? 'n/a' : rates.prompt_tokens_per_second.toFixed(1)}`,
    `decode=${metrics.eval_count ?? 'n/a'} tokens`,
    `decode_ms=${metrics.eval_duration === undefined ? 'n/a' : (metrics.eval_duration / 1_000_000).toFixed(1)}`,
    `decode_tok_s=${rates.decode_tokens_per_second === undefined ? 'n/a' : rates.decode_tokens_per_second.toFixed(1)}`,
    `load_ms=${rates.load_ms === undefined ? 'n/a' : rates.load_ms.toFixed(1)}`,
    `ollama_total_ms=${metrics.total_duration === undefined ? 'n/a' : (metrics.total_duration / 1_000_000).toFixed(1)}`,
    `reason=${input.doneReason || 'n/a'}`,
    `wall_ms=${input.wallMs}`,
  ];
  (input.log ?? console.info)(`[ollama][${input.kind}] ${fields.join(' ')}`);
}

export function logOllamaJobSummary(summary: OllamaTelemetrySummary, log: (line: string) => void = console.info): void {
  const averageDecodeTokensPerSecond = summary.decodeDurationNs > 0 ? (summary.decodeTokens / (summary.decodeDurationNs / 1_000_000_000)) : undefined;
  const averageFirstTokenMs = summary.firstTokenSamples > 0 ? summary.firstTokenTotalMs / summary.firstTokenSamples : undefined;
  log(`[ollama][storyboard] summary requests=${summary.requests} retries=${summary.retries} prompt_tokens_total=${summary.promptTokens} prompt_cached_tokens_total=${summary.cachedPromptTokens} decode_tokens_total=${summary.decodeTokens} prompt_seconds_total=${(summary.promptDurationNs / 1_000_000_000).toFixed(3)} decode_seconds_total=${(summary.decodeDurationNs / 1_000_000_000).toFixed(3)} ollama_seconds_total=${(summary.ollamaDurationNs / 1_000_000_000).toFixed(3)} average_decode_tok_s=${averageDecodeTokensPerSecond === undefined ? 'n/a' : averageDecodeTokensPerSecond.toFixed(1)} average_first_token_ms=${averageFirstTokenMs === undefined ? 'n/a' : averageFirstTokenMs.toFixed(1)} model_load_count=${summary.modelLoadCount} fallback_scenes=${summary.fallbackScenes}`);
}

/**
 * `fetch` wrapper that preserves the existing Chinese error text. Timeout and abort both map to
 * the "超时" message (pre-#64 behavior), every other failure to "连接失败". Error text never
 * contains the prompt or the response body.
 */
export async function fetchOllamaChat(
  url: string,
  init: RequestInit,
  options: { fetch?: typeof fetch; origin?: string } = {},
): Promise<Response> {
  try {
    return await (options.fetch ?? fetch)(url, init);
  } catch (error) {
    const endpoint = options.origin ?? new URL(url).origin;
    if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
      throw new Error(`连接 Ollama 服务超时（${endpoint}）。请确认服务已启动、模型已加载后重试。`);
    }
    throw new Error(`连接 Ollama 服务失败（${endpoint}）。请确认 Ollama 正在运行并监听该地址。`);
  }
}

const DEFAULT_OLLAMA_TIMEOUT_MS = 600_000;

/**
 * Links the caller's cancellation signal with a request timeout. The timer is unref'd and always
 * cleared, so a completed request leaves no pending handle behind. The timeout starts when the
 * request actually fires (after the local slot is acquired), matching pre-#64 behavior.
 */
export function createOllamaRequestSignal(timeoutMs: number, outer?: AbortSignal): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException(`请求超过 ${timeoutMs} 毫秒`, 'TimeoutError')), timeoutMs);
  (timer as unknown as { unref?: () => void }).unref?.();
  const onAbort = () => controller.abort(outer?.reason);
  if (outer?.aborted) onAbort();
  else outer?.addEventListener('abort', onAbort, { once: true });
  return {
    signal: controller.signal,
    dispose: () => {
      clearTimeout(timer);
      outer?.removeEventListener?.('abort', onAbort);
    },
  };
}

export type OllamaChatRequest = {
  baseUrl: string;
  payload: unknown;
  signal?: AbortSignal;
  timeoutMs?: number;
  requestStartedAt?: number;
  fetch?: typeof fetch;
  /** 限流/锁目录来源；默认按现有 OLLAMA_* / LLM_MAX_CONCURRENCY 配置。 */
  config?: LocalLlmConfig;
};

/**
 * One real `/api/chat` request wrapped in the cross-process local slot. Provider HTTP stays in
 * `lib/llm/**`; the timeout signal is created inside the slot.
 */
export async function requestOllamaChat(input: OllamaChatRequest): Promise<OllamaChatResult> {
  const config = input.config ?? readLocalLlmConfig();
  const requestStartedAt = input.requestStartedAt ?? Date.now();
  const url = `${input.baseUrl.replace(/\/+$/, '')}/api/chat`;
  const origin = new URL(url).origin;
  return withLocalLlmSlot(async () => {
    const { signal, dispose } = createOllamaRequestSignal(input.timeoutMs ?? DEFAULT_OLLAMA_TIMEOUT_MS, input.signal);
    try {
      const response = await fetchOllamaChat(url, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input.payload), signal,
      }, { fetch: input.fetch, origin });
      await requireOllamaResponseOk(response);
      return await readOllamaChatResponse(response, requestStartedAt);
    } finally {
      dispose();
    }
  }, config);
}
