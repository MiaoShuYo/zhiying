/**
 * #63 schema 单元测试：统一 Provider/Model/Capability/Task 契约。
 * 覆盖 doc/V1.9.1_issues.md §4.1 的 #63-1..#63-6。
 * 运行：tsx --tsconfig apps/web/tsconfig.json --test apps/web/test/llm-schema.test.ts
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readLocalLlmConfig } from '../src/lib/local-llm-config';
import {
  LlmConfigError,
  findLlmModel,
  findLlmProvider,
  isLlmCapability,
  parseLlmProviderType,
  parseLlmTask,
  readLlmConfig,
  resolveLlmCapabilities,
  resolveLlmModelRef,
} from '../src/lib/llm/config';
import { LLM_CAPABILITIES, LLM_PROVIDER_TYPES, LLM_TASKS } from '../src/lib/llm/types';
import type { LlmConfig } from '../src/lib/llm/types';

/** 一个合法 Provider 定义，可按需覆盖字段（覆盖为 undefined 前先 delete 以测缺字段）。 */
function provider(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'p1',
    type: 'ollama',
    baseUrl: 'http://127.0.0.1:11434',
    models: [{ model: 'qwen3:4b' }],
    defaultModel: 'qwen3:4b',
    ...overrides,
  };
}

function readProviders(...providers: unknown[]): LlmConfig {
  return readLlmConfig({ LLM_PROVIDERS: JSON.stringify(providers) });
}

function configError(action: () => unknown): LlmConfigError {
  let caught: unknown;
  try {
    action();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof LlmConfigError, `期望抛出 LlmConfigError，实际：${String(caught)}`);
  return caught;
}

test('#63-1 ProviderType / Task 枚举校验：合法值通过，非法值抛 LlmConfigError', () => {
  for (const type of LLM_PROVIDER_TYPES) assert.equal(parseLlmProviderType(type), type);
  for (const value of [undefined, null, '', 'Ollama', 'OLLAMA', 'ollama ', 'openai_compatible', 'mistral', 42, {}]) {
    configError(() => parseLlmProviderType(value));
  }

  for (const task of LLM_TASKS) assert.equal(parseLlmTask(task), task);
  for (const value of [undefined, null, '', 'Storyboard', 'regenerate ', 'unknown', 42]) {
    configError(() => parseLlmTask(value));
  }
});

test('#63-2 配置拒绝明文凭据（任意层级），允许 credentialRef', () => {
  const secret = 'sk-live-9f8e7d6c5b4a';
  for (const key of ['apiKey', 'api_key', 'API-KEY', 'token', 'secret', 'password', 'authorization', 'credential', 'credentials']) {
    const error = configError(() => readProviders(provider({ [key]: secret })));
    assert.match(error.message, /明文/);
    assert.match(error.message, /credentialRef/);
    assert.ok(!error.message.includes(secret), `错误文案不得回显凭据值（字段 ${key}）`);
  }

  // 任意层级（Provider → models[] → 嵌套对象）都要拒绝
  const nested = provider({ models: [{ model: 'qwen3:4b', metadata: { auth: { password: secret } } }] });
  const nestedError = configError(() => readProviders(nested));
  assert.match(nestedError.message, /明文/);
  assert.ok(!nestedError.message.includes(secret));

  // credentialRef 只是引用名：允许、原样保留，本版本不解析
  const config = readProviders(provider({ credentialRef: 'ollama-local-credential' }));
  assert.equal(config.providers[0].credentialRef, 'ollama-local-credential');
});

test('#63-3 不同 Provider 的同名模型可共存，按 providerId 解析', () => {
  const config = readProviders(
    provider({ id: 'p-local', models: [{ model: 'qwen3:4b', displayName: '本地', capabilities: ['structured-output'] }] }),
    provider({
      id: 'p-cloud',
      type: 'openai-compatible',
      baseUrl: 'https://llm.example.invalid/v1',
      models: [{ model: 'qwen3:4b', displayName: '云端', capabilities: ['usage', 'json-mode'] }],
    }),
  );

  assert.equal(config.defaultProviderId, 'p-local');
  assert.equal(findLlmModel(config, 'p-local', 'qwen3:4b').displayName, '本地');
  assert.equal(findLlmModel(config, 'p-cloud', 'qwen3:4b').displayName, '云端');
  assert.deepEqual(resolveLlmCapabilities(config, 'p-local', 'qwen3:4b'), ['structured-output']);
  assert.deepEqual(resolveLlmCapabilities(config, 'p-cloud', 'qwen3:4b'), ['usage', 'json-mode']);

  assert.deepEqual(resolveLlmModelRef(config, { providerId: 'p-cloud', model: 'qwen3:4b' }), {
    providerId: 'p-cloud',
    model: 'qwen3:4b',
  });
  assert.deepEqual(resolveLlmModelRef(config, 'qwen3:4b'), { providerId: 'p-local', model: 'qwen3:4b' });

  configError(() => findLlmProvider(config, 'p-missing'));
  configError(() => findLlmModel(config, 'p-local', 'llama3.2:3b'));
  configError(() => resolveLlmModelRef(config, { providerId: 'p-missing', model: 'qwen3:4b' }));
});

test('rejects duplicate model names within a provider after trimming', () => {
  const error = configError(() => readProviders(provider({
    models: [{ model: 'qwen3:4b' }, { model: ' qwen3:4b ', capabilities: ['usage'] }],
  })));
  assert.match(error.message, /LLM_PROVIDERS\[0\]\.models\[1\]\.model.*重复/);
});

test('validates provider baseUrl without echoing embedded credentials', () => {
  for (const baseUrl of ['http://fixture-user@localhost:11434', 'https://:fixture-pass@example.invalid/v1']) {
    const error = configError(() => readProviders(provider({ baseUrl })));
    assert.match(error.message, /LLM_PROVIDERS\[0\]\.baseUrl.*不得包含用户名或密码/);
    assert.doesNotMatch(error.message, /fixture-user|fixture-pass/);
  }
  for (const baseUrl of ['/relative', 'ftp://example.invalid']) {
    const error = configError(() => readProviders(provider({ baseUrl })));
    assert.match(error.message, /baseUrl.*HTTP 或 HTTPS/);
  }
});

test('#63-4 旧 OLLAMA_* env 映射到内置 ollama-local Provider', () => {
  const defaults = readLlmConfig({});
  assert.equal(defaults.providers.length, 1);
  const defaultProvider = defaults.providers[0];
  assert.equal(defaultProvider.id, 'ollama-local');
  assert.equal(defaultProvider.type, 'ollama');
  assert.equal(defaultProvider.baseUrl, 'http://127.0.0.1:11434');
  assert.equal(defaultProvider.defaultModel, 'qwen3:4b');
  assert.equal(defaultProvider.keepAlive, '30m');
  assert.equal(defaultProvider.numCtx, 4096);
  assert.equal(defaultProvider.stream, true);
  assert.deepEqual(defaultProvider.models, [
    { model: 'qwen3:4b', capabilities: ['structured-output', 'streaming', 'usage'] },
  ]);
  assert.equal(defaults.defaultProviderId, 'ollama-local');
  assert.equal(defaults.defaultModel, 'qwen3:4b');
  assert.deepEqual(defaults.warnings, []);

  const custom = readLlmConfig({
    OLLAMA_BASE_URL: 'http://localhost:11434/',
    OLLAMA_MODEL: 'llama3.2:3b',
    OLLAMA_KEEP_ALIVE: '10m',
    OLLAMA_NUM_CTX: '8192',
    OLLAMA_STREAM: 'false',
  });
  assert.equal(custom.providers[0].baseUrl, 'http://127.0.0.1:11434', 'localhost 应归一化为 127.0.0.1');
  assert.equal(custom.providers[0].defaultModel, 'llama3.2:3b');
  assert.deepEqual(custom.providers[0].models, [
    { model: 'llama3.2:3b', capabilities: ['structured-output', 'streaming', 'usage'] },
  ]);
  assert.equal(custom.defaultModel, 'llama3.2:3b');
  assert.equal(custom.providers[0].keepAlive, '10m');
  assert.equal(custom.providers[0].numCtx, 8192);
  assert.equal(custom.providers[0].stream, false);
  assert.deepEqual(custom.warnings, []);

  // 非法值：沿用 readLocalLlmConfig 的 warning 与默认值，不静默吞掉
  const invalidEnv = { OLLAMA_NUM_CTX: '999999', OLLAMA_KEEP_ALIVE: 'forever', OLLAMA_STREAM: 'maybe' };
  const warned = readLlmConfig(invalidEnv);
  assert.equal(warned.providers[0].numCtx, 4096);
  assert.equal(warned.providers[0].keepAlive, '30m');
  assert.equal(warned.providers[0].stream, true);
  assert.equal(warned.warnings.length, 3);
  assert.deepEqual(warned.warnings, readLocalLlmConfig(invalidEnv).warnings);

  // 空白 LLM_PROVIDERS 视为未设置，继续走旧 env 兼容
  const blank = readLlmConfig({ LLM_PROVIDERS: '   ', OLLAMA_MODEL: 'gemma3:4b' });
  assert.equal(blank.defaultModel, 'gemma3:4b');
});

test('#63-5 capability 只认显式声明，缺失为安全默认 []，不按模型名猜测', () => {
  const config = readProviders(
    provider({
      models: [{ model: 'qwen3:4b' }, { model: 'llama3.2:3b', capabilities: ['json-mode', 'usage'] }],
    }),
  );

  assert.deepEqual(resolveLlmCapabilities(config, 'p1', 'qwen3:4b'), []);
  assert.equal(findLlmModel(config, 'p1', 'qwen3:4b').capabilities, undefined);
  assert.deepEqual(resolveLlmCapabilities(config, 'p1', 'llama3.2:3b'), ['json-mode', 'usage']);

  for (const capability of LLM_CAPABILITIES) assert.equal(isLlmCapability(capability), true);
  for (const value of [undefined, null, '', 'structured_output', 'structured-output ', 'structuredoutput', 'guessing', 1]) {
    assert.equal(isLlmCapability(value), false);
  }

  // 显式声明非法 capability → 明确报错，不做兜底
  const error = configError(() =>
    readProviders(provider({ models: [{ model: 'qwen3:4b', capabilities: ['json-mode', 'gpt-4-turbo'] }] })),
  );
  assert.match(error.message, /capability/);

  // 模型名里带能力字样也不能被"猜"出 capability
  const trickyModel = 'qwen3:4b-json-structured-output';
  const notGuessed = readProviders(provider({ models: [{ model: trickyModel }], defaultModel: trickyModel }));
  assert.deepEqual(resolveLlmCapabilities(notGuessed, 'p1', trickyModel), []);
});

test('#63-6 配置健壮性：重复 id / defaultModel 不一致 / 缺字段 / 非法 JSON 均明确报错', () => {
  assert.match(configError(() => readProviders(provider({ id: 'dup' }), provider({ id: 'dup' }))).message, /重复/);
  assert.match(configError(() => readProviders(provider({ defaultModel: 'missing:1b' }))).message, /defaultModel/);

  const missingBaseUrl = provider();
  delete missingBaseUrl.baseUrl;
  assert.match(configError(() => readProviders(missingBaseUrl)).message, /baseUrl/);

  const missingModels = provider();
  delete missingModels.models;
  assert.match(configError(() => readProviders(missingModels)).message, /models/);

  assert.match(configError(() => readLlmConfig({ LLM_PROVIDERS: '{ not json' })).message, /JSON/);
  assert.match(configError(() => readLlmConfig({ LLM_PROVIDERS: '{"providers":[]}' })).message, /数组/);
  assert.match(configError(() => readLlmConfig({ LLM_PROVIDERS: '[]' })).message, /至少/);

  // 非法 JSON 中即使含有凭据字符也不得回显
  const secret = 'sk-leak-000111';
  const invalidJsonError = configError(() => readLlmConfig({ LLM_PROVIDERS: `{"apiKey":"${secret}"` }));
  assert.ok(!invalidJsonError.message.includes(secret));

  // 旧 env 的 warning 不得包含凭据内容
  const leaky = readLlmConfig({ OLLAMA_KEEP_ALIVE: 'forever', OLLAMA_BASE_URL: 'http://user:pa55w0rd@localhost:11434' });
  assert.ok(leaky.warnings.length >= 2);
  for (const warning of leaky.warnings) {
    assert.ok(!warning.includes('pa55w0rd'), 'warning 不得回显凭据内容');
  }
});
