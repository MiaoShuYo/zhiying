/**
 * 统一 LLM 数据契约（V1.9.1 · #63）。
 *
 * 本文件只放类型与常量，不放实现；配置读取见 `./config`，Gateway 见 `./gateway`。
 * 模型由 (providerId, model) 二元组确定；capability 必须显式声明，不从模型名推断。
 */

export const LLM_PROVIDER_TYPES = ['ollama', 'openai', 'anthropic', 'gemini', 'openai-compatible'] as const;
export type LlmProviderType = (typeof LLM_PROVIDER_TYPES)[number];

export const LLM_TASKS = ['storyboard', 'regenerate', 'pronunciation'] as const;
export type LlmTask = (typeof LLM_TASKS)[number];

export const LLM_CAPABILITIES = ['structured-output', 'json-mode', 'streaming', 'usage', 'tool-calling', 'vision'] as const;
export type LlmCapability = (typeof LLM_CAPABILITIES)[number];

export type LlmModelDefinition = { model: string; displayName?: string; capabilities?: LlmCapability[] };

export type LlmProviderDefinition = {
  id: string;
  type: LlmProviderType;
  baseUrl: string;
  models: LlmModelDefinition[];
  defaultModel: string;
  credentialRef?: string;
  keepAlive?: string;
  numCtx?: number;
  stream?: boolean;
};

export type LlmConfig = {
  providers: LlmProviderDefinition[];
  defaultProviderId: string;
  defaultModel: string;
  warnings: string[];
};

export type LlmModelRef = { providerId: string; model: string };

export type LlmMessage = {
  role: 'system' | 'user' | 'assistant';
  content: string;
  provenance?: { trust: import('../content-trust').TrustLevel; source?: import('../content-trust').ContentSource };
};

export type LlmRuntimeOptions = { keepAlive?: string; numCtx?: number; think?: boolean };

/** #347 成本上下文：调用点必须透传 projectId（缺上下文的调用不挂账，不许静默记 0）。 */
export type LlmBilling = { projectId: string; stage?: string; taskId?: string };

export type LlmGenerateInput = {
  task: LlmTask;
  model: LlmModelRef | string; // string = config.defaultProviderId 下的模型名
  messages: LlmMessage[];
  schema?: Record<string, unknown>; // canonical JSON Schema
  maxOutputTokens?: number;
  temperature?: number;
  timeoutMs?: number; // 默认 600_000
  options?: LlmRuntimeOptions;
  billing?: LlmBilling; // #347：提供即挂账（准入在 fetch 前，402/409 原样抛）
};

export type LlmFinishReason = 'stop' | 'length' | 'refusal' | 'error' | 'unknown';

export type LlmUsage = {
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  totalDurationMs?: number;
  loadDurationMs?: number;
  promptDurationMs?: number;
  generationDurationMs?: number;
  firstTokenMs?: number;
};

export type LlmResult<T = unknown> = {
  text: string;
  parsed?: T;
  finishReason?: LlmFinishReason;
  usage?: LlmUsage;
  providerRequestId?: string;
  model: string;
  providerId: string;
  latencyMs: number;
};

export interface LlmAdapter {
  readonly type: LlmProviderType;
  generate<T = unknown>(input: LlmGenerateInput, context: { provider: LlmProviderDefinition; signal: AbortSignal }): Promise<LlmResult<T>>;
}

export interface LlmGateway {
  generate<T = unknown>(input: LlmGenerateInput): Promise<LlmResult<T>>;
  capabilities(providerId: string, model: string): LlmCapability[];
}
