/**
 * 统一 LLM 配置读取（V1.9.1 · #63）。
 *
 * 优先读取 `LLM_PROVIDERS`（JSON 数组）；未设置时把旧的 `OLLAMA_*` 环境变量
 * 映射为内置 `ollama-local` Provider，保持零迁移启动。规则见 doc/V1.9.1_issues.md §2.3：
 * - 不静默降级：非法 JSON / 缺字段 / 重复 id 一律抛 LlmConfigError；
 * - 配置不得保存明文凭据（只允许 credentialRef 引用名）；
 * - capability 只认显式声明，缺失为 []，不按模型名猜测；
 * - 错误与 warning 文案不得回显凭据值。
 */

import { readLocalLlmConfig } from '../local-llm-config';
import { LLM_CAPABILITIES, LLM_PROVIDER_TYPES, LLM_TASKS } from './types';
import type {
  LlmCapability,
  LlmConfig,
  LlmModelDefinition,
  LlmModelRef,
  LlmProviderDefinition,
  LlmProviderType,
  LlmTask,
} from './types';

/** 配置读取阶段的显式错误；消息中不得包含凭据内容。 */
export class LlmConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LlmConfigError';
  }
}

/** 旧 Ollama 环境变量映射出的内置 Provider（#63 兼容性要求）。 */
const LEGACY_PROVIDER_ID = 'ollama-local';

/** 旧 OLLAMA_* 映射时使用的默认能力：本地 Ollama 现有行为已覆盖这三项。 */
const LEGACY_CAPABILITIES: LlmCapability[] = ['structured-output', 'streaming', 'usage'];

/** 键名归一化（忽略大小写与 `_`/`-`）后命中即视为明文凭据字段。 */
const FORBIDDEN_CREDENTIAL_KEYS = new Set(['apikey', 'token', 'secret', 'password', 'authorization', 'credential', 'credentials']);

const PROVIDER_TYPE_VALUES: readonly string[] = LLM_PROVIDER_TYPES;
const TASK_VALUES: readonly string[] = LLM_TASKS;
const CAPABILITY_VALUES: readonly string[] = LLM_CAPABILITIES;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeCredentialKey(key: string): string {
  return key.toLowerCase().replace(/[_-]/g, '');
}

/**
 * 递归扫描任意层级的键名，拒绝明文凭据字段（rule 3）。
 * 只回显字段名，不回显字段值；`credentialRef` 归一化为 `credentialref`，不在拒绝集合内。
 */
function assertNoPlaintextCredentials(value: unknown, path: string): void {
  if (Array.isArray(value)) {
    value.forEach((entry, index) => assertNoPlaintextCredentials(entry, `${path}[${index}]`));
    return;
  }
  if (!isRecord(value)) return;
  for (const [key, child] of Object.entries(value)) {
    const childPath = path ? `${path}.${key}` : key;
    if (FORBIDDEN_CREDENTIAL_KEYS.has(normalizeCredentialKey(key))) {
      throw new LlmConfigError(
        `LLM_PROVIDERS 中的字段「${childPath}」是明文凭据字段；配置不得保存明文凭据（API Key / Token 等），请改用 credentialRef 引用凭据。`,
      );
    }
    assertNoPlaintextCredentials(child, childPath);
  }
}

export function parseLlmProviderType(value: unknown): LlmProviderType {
  if (typeof value === 'string' && PROVIDER_TYPE_VALUES.includes(value)) return value as LlmProviderType;
  throw new LlmConfigError(`LLM Provider 类型非法，合法值为 ${LLM_PROVIDER_TYPES.join(' / ')}`);
}

export function parseLlmTask(value: unknown): LlmTask {
  if (typeof value === 'string' && TASK_VALUES.includes(value)) return value as LlmTask;
  throw new LlmConfigError(`LLM 任务类型非法，合法值为 ${LLM_TASKS.join(' / ')}`);
}

export function isLlmCapability(value: unknown): value is LlmCapability {
  return typeof value === 'string' && CAPABILITY_VALUES.includes(value);
}

function requireNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new LlmConfigError(`${label} 必须是非空字符串`);
  }
  return value.trim();
}

function parseBaseUrl(value: unknown, label: string): string {
  const baseUrl = requireNonEmptyString(value, label);
  const url = URL.parse(baseUrl);
  if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) {
    throw new LlmConfigError(`${label} 必须是有效的 HTTP 或 HTTPS URL`);
  }
  if (url.username || url.password) {
    throw new LlmConfigError(`${label} 不得包含用户名或密码，请改用 credentialRef 引用凭据`);
  }
  return baseUrl;
}

function parseModelDefinition(raw: unknown, providerId: string, index: number): LlmModelDefinition {
  const label = `Provider「${providerId}」的 models[${index}]`;
  if (!isRecord(raw)) throw new LlmConfigError(`${label} 必须是对象`);

  const definition: LlmModelDefinition = { model: requireNonEmptyString(raw.model, `${label}.model`) };

  if (raw.displayName !== undefined) {
    if (typeof raw.displayName !== 'string') throw new LlmConfigError(`${label}.displayName 必须是字符串`);
    definition.displayName = raw.displayName;
  }

  if (raw.capabilities !== undefined) {
    if (!Array.isArray(raw.capabilities)) throw new LlmConfigError(`${label}.capabilities 必须是 capability 数组`);
    definition.capabilities = raw.capabilities.map((capability, capabilityIndex) => {
      if (!isLlmCapability(capability)) {
        const shown = typeof capability === 'string' ? `「${capability}」` : '';
        throw new LlmConfigError(
          `${label}.capabilities[${capabilityIndex}] 是非法 capability${shown}，合法值为 ${LLM_CAPABILITIES.join(' / ')}`,
        );
      }
      return capability;
    });
  }

  return definition;
}

function parseProviderType(raw: unknown, providerId: string): LlmProviderType {
  try {
    return parseLlmProviderType(raw);
  } catch {
    throw new LlmConfigError(`Provider「${providerId}」的 type 非法，合法值为 ${LLM_PROVIDER_TYPES.join(' / ')}`);
  }
}

function parseProviderDefinition(raw: unknown, index: number, seenIds: Set<string>): LlmProviderDefinition {
  const label = `LLM_PROVIDERS[${index}]`;
  if (!isRecord(raw)) throw new LlmConfigError(`${label} 必须是对象`);

  const id = requireNonEmptyString(raw.id, `${label}.id`);
  if (seenIds.has(id)) throw new LlmConfigError(`LLM_PROVIDERS 中存在重复的 Provider id「${id}」`);
  seenIds.add(id);

  const type = parseProviderType(raw.type, id);
  const baseUrl = parseBaseUrl(raw.baseUrl, `${label}.baseUrl`);

  if (!Array.isArray(raw.models) || raw.models.length === 0) {
    throw new LlmConfigError(`Provider「${id}」的 models 必须是非空数组`);
  }
  const seenModels = new Set<string>();
  const models = raw.models.map((model, modelIndex) => {
    const definition = parseModelDefinition(model, id, modelIndex);
    if (seenModels.has(definition.model)) {
      throw new LlmConfigError(`${label}.models[${modelIndex}].model 与同一 Provider 的模型名重复`);
    }
    seenModels.add(definition.model);
    return definition;
  });

  const defaultModel = requireNonEmptyString(raw.defaultModel, `Provider「${id}」的 defaultModel`);
  if (!models.some(model => model.model === defaultModel)) {
    throw new LlmConfigError(`Provider「${id}」的 defaultModel「${defaultModel}」不在 models 中`);
  }

  const provider: LlmProviderDefinition = { id, type, baseUrl, models, defaultModel };

  if (raw.credentialRef !== undefined) {
    if (typeof raw.credentialRef !== 'string') {
      throw new LlmConfigError(`Provider「${id}」的 credentialRef 必须是字符串`);
    }
    provider.credentialRef = raw.credentialRef;
  }
  if (raw.keepAlive !== undefined) {
    if (typeof raw.keepAlive !== 'string') throw new LlmConfigError(`Provider「${id}」的 keepAlive 必须是字符串`);
    provider.keepAlive = raw.keepAlive;
  }
  if (raw.numCtx !== undefined) {
    if (!Number.isSafeInteger(raw.numCtx) || (raw.numCtx as number) < 1) {
      throw new LlmConfigError(`Provider「${id}」的 numCtx 必须是正整数`);
    }
    provider.numCtx = raw.numCtx as number;
  }
  if (raw.stream !== undefined) {
    if (typeof raw.stream !== 'boolean') throw new LlmConfigError(`Provider「${id}」的 stream 必须是布尔值`);
    provider.stream = raw.stream;
  }

  return provider;
}

/**
 * 旧 env 兼容（rule 1）：复用 readLocalLlmConfig 的解析与 warning，不改其语义。
 * 生成的唯一 Provider id 为 `ollama-local`，能力为本地 Ollama 已支持的显式默认集合。
 */
function readLegacyOllamaConfig(env: Record<string, string | undefined>): LlmConfig {
  const local = readLocalLlmConfig(env);
  const provider: LlmProviderDefinition = {
    id: LEGACY_PROVIDER_ID,
    type: 'ollama',
    baseUrl: local.baseUrl,
    models: [{ model: local.model, capabilities: [...LEGACY_CAPABILITIES] }],
    defaultModel: local.model,
    keepAlive: local.keepAlive,
    numCtx: local.numCtx,
    stream: local.stream,
  };
  return {
    providers: [provider],
    defaultProviderId: LEGACY_PROVIDER_ID,
    defaultModel: local.model,
    warnings: [...local.warnings],
  };
}

/**
 * 读取统一 LLM 配置。
 * 设置了 `LLM_PROVIDERS`（非空白）时走 JSON 校验；否则用旧 `OLLAMA_*` 映射到 `ollama-local`。
 */
export function readLlmConfig(env: Record<string, string | undefined> = process.env): LlmConfig {
  const rawProviders = env.LLM_PROVIDERS?.trim();
  if (!rawProviders) return readLegacyOllamaConfig(env);

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawProviders);
  } catch {
    throw new LlmConfigError('LLM_PROVIDERS 不是合法的 JSON（期望 Provider 数组）');
  }

  assertNoPlaintextCredentials(parsed, '');

  if (!Array.isArray(parsed)) throw new LlmConfigError('LLM_PROVIDERS 必须是 JSON 数组');
  if (parsed.length === 0) throw new LlmConfigError('LLM_PROVIDERS 至少需要一个 Provider');

  const seenIds = new Set<string>();
  const providers = parsed.map((provider, index) => parseProviderDefinition(provider, index, seenIds));
  const first = providers[0];

  return {
    providers,
    defaultProviderId: first.id,
    defaultModel: first.defaultModel,
    warnings: [],
  };
}

export function findLlmProvider(config: LlmConfig, providerId: string): LlmProviderDefinition {
  const provider = config.providers.find(candidate => candidate.id === providerId);
  if (!provider) throw new LlmConfigError(`未找到 LLM Provider「${providerId}」`);
  return provider;
}

export function findLlmModel(config: LlmConfig, providerId: string, model: string): LlmModelDefinition {
  const provider = findLlmProvider(config, providerId);
  const definition = provider.models.find(candidate => candidate.model === model);
  if (!definition) throw new LlmConfigError(`Provider「${providerId}」未声明模型「${model}」`);
  return definition;
}

/** capability 可被业务层查询：只返回显式声明，缺失为 []（安全默认，不猜模型名）。 */
export function resolveLlmCapabilities(config: LlmConfig, providerId: string, model: string): LlmCapability[] {
  return [...(findLlmModel(config, providerId, model).capabilities ?? [])];
}

/**
 * 解析模型引用：string → `config.defaultProviderId` 下的模型名；对象形式按 providerId 解析。
 * 额外校验 providerId / model 是否存在，避免把拼写错误的引用静默带到请求层。
 */
export function resolveLlmModelRef(config: LlmConfig, model: LlmModelRef | string): LlmModelRef {
  if (typeof model === 'string') {
    const modelId = model.trim();
    if (!modelId) throw new LlmConfigError('模型名不能为空');
    findLlmModel(config, config.defaultProviderId, modelId);
    return { providerId: config.defaultProviderId, model: modelId };
  }

  if (!isRecord(model)) throw new LlmConfigError('模型引用必须是字符串或 { providerId, model } 对象');
  const providerId = requireNonEmptyString(model.providerId, '模型引用的 providerId');
  const modelId = requireNonEmptyString(model.model, '模型引用的 model');
  findLlmModel(config, providerId, modelId);
  return { providerId, model: modelId };
}
