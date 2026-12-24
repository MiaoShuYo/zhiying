/**
 * #64 统一 LLM Gateway 单测（doc/V1.9.1_issues.md §4.2）。
 *
 * 全部使用注入的 fixture fetch，不连接真实 Ollama、不发外网请求。
 * 该文件只消费 canonical LlmGateway 接口；供应商 HTTP 细节在 llm/ollama-* 内。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createLlmGateway } from '../src/lib/llm/gateway';
import { OllamaHttpError, readOllamaChatResponse, redactUpstreamErrorDetail } from '../src/lib/llm/ollama-transport';
import { readOllamaChatResponse as readOllamaChatResponseFromPipeline } from '../src/lib/pipeline';
import type { LlmConfig, LlmGenerateInput, LlmProviderDefinition } from '../src/lib/llm/types';

// 跨进程 slot 目录放到临时目录，避免测试在仓库外创建 data/ollama-locks。
process.env.OLLAMA_LOCK_DIR = mkdtempSync(join(tmpdir(), 'm2v-llm-gateway-'));

const MODEL = 'qwen3:4b';
const PROVIDER: LlmProviderDefinition = {
  id: 'ollama-local',
  type: 'ollama',
  baseUrl: 'http://127.0.0.1:11434',
  models: [{ model: MODEL, capabilities: ['structured-output', 'streaming', 'usage'] }],
  defaultModel: MODEL,
  keepAlive: '30m',
  numCtx: 4096,
  stream: true,
};

function fixtureConfig(overrides: Partial<LlmConfig> = {}): LlmConfig {
  return {
    providers: [PROVIDER],
    defaultProviderId: 'ollama-local',
    defaultModel: MODEL,
    warnings: [],
    ...overrides,
  };
}

type CapturedCall = { url: string; init: RequestInit; body: Record<string, unknown> };

/** Records every request and replays a canned response; no network is touched. */
function fixtureFetch(handler: (url: string, body: Record<string, unknown>) => Response | Promise<Response>): { fetch: typeof fetch; calls: CapturedCall[] } {
  const calls: CapturedCall[] = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    calls.push({ url, init: init ?? {}, body });
    return handler(url, body);
  }) as typeof fetch;
  return { fetch: impl, calls };
}

/** NDJSON as Ollama streams it with `stream: true`. */
function ndjson(chunks: unknown[], headers: Record<string, string> = { 'content-type': 'application/x-ndjson' }): Response {
  return new Response(chunks.map(chunk => `${JSON.stringify(chunk)}\n`).join(''), { headers });
}

function generateInput(overrides: Partial<LlmGenerateInput> = {}): LlmGenerateInput {
  return { task: 'storyboard', model: MODEL, messages: [{ role: 'user', content: 'SECRET_PROMPT_TEXT' }], ...overrides };
}

/** Input that never contains a raw response shape for the business layer to inspect. */
function respondWithContent(content: string, extra: Record<string, unknown> = {}): Response {
  return ndjson([{ message: { content }, done: true, done_reason: 'stop', ...extra }]);
}

// #64-1 普通文本响应
test('#64-1 streams NDJSON text, maps stop, timing and identity', async () => {
  const fixture = fixtureFetch(() => ndjson([
    { message: { content: '你好' }, done: false },
    { message: { content: '，世界' }, done: true, done_reason: 'stop' },
  ]));
  const gateway = createLlmGateway(fixtureConfig(), { fetch: fixture.fetch });
  const result = await gateway.generate(generateInput({ maxOutputTokens: 512, temperature: 0.2 }));

  assert.equal(result.text, '你好，世界');
  assert.equal(result.finishReason, 'stop');
  assert.ok(result.latencyMs >= 0);
  assert.equal(result.model, MODEL);
  assert.equal(result.providerId, 'ollama-local');

  assert.equal(fixture.calls.length, 1);
  const call = fixture.calls[0];
  assert.equal(call.url, 'http://127.0.0.1:11434/api/chat');
  assert.equal(call.body.model, MODEL);
  assert.equal(call.body.stream, true);
  assert.equal(call.body.keep_alive, '30m');
  assert.equal(call.body.think, false);
  assert.deepEqual(call.body.options, { num_predict: 512, num_ctx: 4096, temperature: 0.2 });
});

// #64-2 structured output：schema → format；JSON 文本解析，非 JSON 不抛
test('#64-2 maps canonical schema to format and parses only valid JSON', async () => {
  const schema = {
    type: 'object',
    properties: { scenes: { type: 'array', items: { type: 'object' } } },
    required: ['scenes'],
    additionalProperties: false,
  };
  const fixture = fixtureFetch(() => respondWithContent('{"scenes":[{"narration":"ok"}]}'));
  const gateway = createLlmGateway(fixtureConfig(), { fetch: fixture.fetch });
  const result = await gateway.generate(generateInput({ schema }));

  assert.deepEqual(fixture.calls[0].body.format, schema);
  assert.deepEqual(result.parsed, { scenes: [{ narration: 'ok' }] });

  const invalid = fixtureFetch(() => respondWithContent('不是 JSON 文本'));
  const plain = await createLlmGateway(fixtureConfig(), { fetch: invalid.fetch }).generate(generateInput({ schema }));
  assert.equal(plain.text, '不是 JSON 文本');
  assert.equal(plain.parsed, undefined, 'invalid JSON does not set parsed and does not throw');
  assert.deepEqual(invalid.calls[0].body.format, schema);
});

// #64-3 finishReason
test('#64-3 maps done_reason length and missing reason', async () => {
  const lengthFixture = fixtureFetch(() => ndjson([{ message: { content: '{"scenes":[' }, done: true, done_reason: 'length' }]));
  const truncated = await createLlmGateway(fixtureConfig(), { fetch: lengthFixture.fetch }).generate(generateInput());
  assert.equal(truncated.finishReason, 'length');

  const missing = fixtureFetch(() => ndjson([{ message: { content: 'ok' }, done: true }]));
  const unknown = await createLlmGateway(fixtureConfig(), { fetch: missing.fetch }).generate(generateInput());
  assert.equal(unknown.finishReason, 'unknown');
});

// #64-4 HTTP / timeout / network errors keep existing Chinese copy and never leak the prompt
test('#64-4 maps HTTP, timeout and network failures without leaking prompt text', async () => {
  const httpFixture = fixtureFetch(() => new Response('server failure', { status: 500 }));
  const httpError = await createLlmGateway(fixtureConfig(), { fetch: httpFixture.fetch }).generate(generateInput()).catch(error => error);
  assert.ok(httpError instanceof OllamaHttpError);
  assert.equal(httpError.status, 500);
  assert.match(httpError.message, /Ollama 请求失败 \(500\)：server failure/);
  assert.doesNotMatch(httpError.message, /SECRET_PROMPT_TEXT/);

  const timeoutFixture = fixtureFetch(() => { throw new DOMException('timed out', 'TimeoutError'); });
  const timeoutError = await createLlmGateway(fixtureConfig(), { fetch: timeoutFixture.fetch }).generate(generateInput()).catch(error => error);
  assert.match(timeoutError.message, /连接 Ollama 服务超时（http:\/\/127\.0\.0\.1:11434）/);
  assert.doesNotMatch(timeoutError.message, /SECRET_PROMPT_TEXT/);

  const abortFixture = fixtureFetch(() => { throw new DOMException('aborted', 'AbortError'); });
  const abortError = await createLlmGateway(fixtureConfig(), { fetch: abortFixture.fetch }).generate(generateInput()).catch(error => error);
  assert.match(abortError.message, /连接 Ollama 服务超时/);

  const networkFixture = fixtureFetch(() => { throw new TypeError('fetch failed'); });
  const networkError = await createLlmGateway(fixtureConfig(), { fetch: networkFixture.fetch }).generate(generateInput()).catch(error => error);
  assert.match(networkError.message, /连接 Ollama 服务失败（http:\/\/127\.0\.0\.1:11434）/);
  assert.doesNotMatch(networkError.message, /SECRET_PROMPT_TEXT/);
});

// #64-5 metrics → usage；非流式 JSON 响应也可解析
test('#64-5 maps Ollama counters/durations to unified usage and reads non-streaming JSON', async () => {
  const fixture = fixtureFetch(() => ndjson([
    { message: { content: 'metrics' }, done: false },
    {
      message: { content: '' }, done: true, done_reason: 'stop',
      total_duration: 2_000_000_000, load_duration: 100_000_000,
      prompt_eval_count: 50, prompt_eval_cached_count: 20, prompt_eval_duration: 30_000_000,
      eval_count: 10, eval_duration: 500_000_000,
    },
  ]));
  const result = await createLlmGateway(fixtureConfig(), { fetch: fixture.fetch }).generate(generateInput());
  assert.equal(result.usage?.inputTokens, 50);
  assert.equal(result.usage?.cachedInputTokens, 20);
  assert.equal(result.usage?.outputTokens, 10);
  assert.equal(result.usage?.totalDurationMs, 2000);
  assert.equal(result.usage?.loadDurationMs, 100);
  assert.equal(result.usage?.promptDurationMs, 30);
  assert.equal(result.usage?.generationDurationMs, 500);
  assert.ok((result.usage?.firstTokenMs ?? -1) >= 0);

  const nonStreaming = fixtureFetch(() => new Response(JSON.stringify({
    message: { content: '{"ok":true}' }, done: true, done_reason: 'stop', prompt_eval_count: 4, eval_count: 3,
  }), { headers: { 'content-type': 'application/json' } }));
  const parsed = await createLlmGateway(fixtureConfig({ providers: [{ ...PROVIDER, stream: false }] }), { fetch: nonStreaming.fetch }).generate(generateInput());
  assert.equal(nonStreaming.calls[0].body.stream, false);
  assert.equal(parsed.text, '{"ok":true}');
  assert.deepEqual(parsed.parsed, { ok: true });
  assert.equal(parsed.usage?.inputTokens, 4);
  assert.equal(parsed.usage?.outputTokens, 3);
});

// 唯一实现的 adapter：其他 provider type 明确报错，且不发请求；capability 走显式声明
test('#64 Ollama is the only implemented adapter and capabilities come from the config', async () => {
  const fixture = fixtureFetch(() => respondWithContent('unused'));
  const config = fixtureConfig();
  config.providers.push({
    id: 'online', type: 'openai', baseUrl: 'https://api.example.com',
    models: [{ model: 'gpt-test', capabilities: [] }], defaultModel: 'gpt-test',
  });
  const gateway = createLlmGateway(config, { fetch: fixture.fetch });
  const error = await gateway.generate({ task: 'storyboard', model: { providerId: 'online', model: 'gpt-test' }, messages: [{ role: 'user', content: 'x' }] }).catch(value => value);
  assert.match(error.message, /Provider 类型尚未在本版本实现/);
  assert.equal(fixture.calls.length, 0, 'unimplemented provider must not send any request');

  assert.deepEqual(gateway.capabilities('ollama-local', MODEL), ['structured-output', 'streaming', 'usage']);
  assert.deepEqual(gateway.capabilities('online', 'gpt-test'), []);

  const badTask = await gateway.generate({ ...generateInput(), task: 'unknown' as never }).catch(value => value);
  assert.match(badTask.message, /任务类型非法/);
});

// #64-6 迁移兼容：pipeline 的旧导出仍指向 transport 实现（行为由 test:p0 / test:p1 回归）
test('#64-6 pipeline re-exports the migrated transport symbols', () => {
  assert.equal(readOllamaChatResponseFromPipeline, readOllamaChatResponse);
});

// #64-7 pipeline 内无直连 Ollama 的 HTTP
test('#64-7 pipeline contains no direct Ollama HTTP and provider HTTP stays in lib/llm', () => {
  const pipelineSource = readFileSync(new URL('../src/lib/pipeline.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(pipelineSource, /\/api\/chat/, 'pipeline must not build the Ollama endpoint itself');
  assert.doesNotMatch(pipelineSource, /OLLAMA_BASE_URL/);
  assert.doesNotMatch(pipelineSource, /\b(fetchOllamaChat|requestOllamaChat)\s*\(/, 'pipeline must not call the transport directly');

  const transportSource = readFileSync(new URL('../src/lib/llm/ollama-transport.ts', import.meta.url), 'utf8');
  assert.match(transportSource, /\/api\/chat/, 'provider HTTP lives in lib/llm/**');
});

// #347 C06（Chief 12-24 裁决：本版必修）：上游错误正文先脱敏、再截断——
// 401 等错误消息不得回显 api_key/token/secret 值或原始 Authorization 头。
test('#347-C06 upstream error detail is redacted before truncation', async () => {
  const secretKey = 'sk-super-secret-value-1234567890';
  const secretToken = 'topsecrettoken42';
  const fixture = fixtureFetch(() => new Response(
    JSON.stringify({ error: 'unauthorized', api_key: secretKey, authorization: `Bearer ${secretToken}` }),
    { status: 401, headers: { 'content-type': 'application/json' } },
  ));
  const gateway = createLlmGateway(fixtureConfig(), { fetch: fixture.fetch });
  const error = await gateway.generate(generateInput()).catch(value => value);
  assert.ok(error instanceof Error, `应抛出上游错误，实际 ${String(error)}`);
  assert.match(error.message, /401/, '状态码必须保留，便于定位');
  assert.ok(!error.message.includes(secretKey), '错误消息不得含 api_key 值');
  assert.ok(!error.message.includes(secretToken), '错误消息不得含 Authorization/Bearer 值');
  assert.match(error.message, /\[已脱敏\]/, '被脱敏的位置必须有显式标记');

  // 直接单测脱敏函数：键名按共享 SECRET_FIELD 判定，Bearer 复合值整段吃掉，非敏感字段不误伤。
  const raw = 'Authorization: Bearer abc123def456, {"model":"qwen3:4b","token":"t-xyz","note":"keep-me"}';
  const redacted = redactUpstreamErrorDetail(raw);
  assert.ok(!redacted.includes('abc123def456'), 'Bearer 值必须被脱敏');
  assert.ok(!redacted.includes('t-xyz'), 'token 值必须被脱敏');
  assert.ok(redacted.includes('keep-me'), '非敏感字段不得误伤');
  assert.ok(redacted.includes('qwen3:4b'), '模型名等非敏感正文保留');
  assert.ok(redacted.length <= raw.length, '脱敏不放大正文');
});
