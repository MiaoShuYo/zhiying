/**
 * #372 本地 Ollama 生成器（P3 从 run-local-ollama.ts 抽出，供 Web API / CLI / 实跑脚本共用）：
 * 只访问本地 Ollama `/api/chat`（非流式），记录 prompt/eval tokens、总耗时与冷加载耗时；
 * 不调用任何在线付费 Provider。超时/不可用如实返回 error 状态（由 runner 记 unknown，不折 0）。
 */
import type { BenchGenerateInput, BenchGenerator, GeneratorResult } from './types';

export const DEFAULT_OLLAMA_BASE_URL = 'http://127.0.0.1:11434';

/** 默认提示词 v1（与 P2 实跑一致） */
export const DEFAULT_BENCH_PROMPT_V1 =
  '你是严谨的中文知识助手。请严格按材料与要求作答，直接输出最终答案，不要输出与题目无关的内容。若题目要求输出 JSON，只输出一个合法 JSON 对象，不要加代码围栏或解释。\n\n题目：\n{{input}}';

export type OllamaGeneratorOptions = {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  /** 覆盖请求超时（缺省用 config.params.timeoutMs ?? 120000） */
  timeoutMs?: number;
};

/** 仅本机回环地址允许作为 Ollama 端点（成本口径：仅本地推理，不接在线付费）。 */
export function isLocalOllamaUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

export function makeOllamaGenerator(options: OllamaGeneratorOptions = {}): BenchGenerator {
  const baseUrl = (options.baseUrl ?? DEFAULT_OLLAMA_BASE_URL).replace(/\/+$/, '');
  const doFetch = options.fetchImpl ?? fetch;
  return async ({ prompt, config, signal: externalSignal }: BenchGenerateInput): Promise<GeneratorResult> => {
    const model = config.model;
    const started = Date.now();
    const timeoutMs = options.timeoutMs ?? config.params.timeoutMs ?? 120000;
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = externalSignal ? AbortSignal.any([timeoutSignal, externalSignal]) : timeoutSignal;
    let response: Response;
    try {
      response = await doFetch(`${baseUrl}/api/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model,
          stream: false,
          think: false,
          messages: [{ role: 'user', content: prompt }],
          options: {
            temperature: config.params.temperature,
            top_p: config.params.topP,
            top_k: config.params.topK,
            num_ctx: config.params.numCtx,
            num_predict: config.params.maxTokens,
            seed: config.params.seed,
          },
          keep_alive: '10m',
        }),
        signal,
      });
    } catch (error) {
      const name = error instanceof Error ? error.name : '';
      return { error: name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'unavailable', errorMessage: error instanceof Error ? error.message : String(error) };
    }
    if (!response.ok) return { error: 'error', errorMessage: `Ollama HTTP ${response.status}` };
    const data = (await response.json()) as { message?: { content?: string }; prompt_eval_count?: number; eval_count?: number; total_duration?: number; load_duration?: number };
    const ns = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);
    const loadNs = ns(data.load_duration);
    const totalNs = ns(data.total_duration);
    const loadMs = loadNs === null ? null : Math.round(loadNs / 1e6);
    const latencyMs = totalNs === null ? (Date.now() - started) : Math.max(0, Math.round((totalNs - (loadNs ?? 0)) / 1e6));
    const promptTokens = typeof data.prompt_eval_count === 'number' ? data.prompt_eval_count : null;
    const evalTokens = typeof data.eval_count === 'number' ? data.eval_count : null;
    return {
      text: typeof data.message?.content === 'string' ? data.message.content : '',
      latencyMs,
      loadMs,
      usage: { promptTokens, evalTokens, totalTokens: promptTokens !== null && evalTokens !== null ? promptTokens + evalTokens : null },
      seedSupported: true,
    };
  };
}
