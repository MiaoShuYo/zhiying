/**
 * Unified LLM gateway (doc V1.9.1 §2.4). Business code calls `generate` with canonical input and
 * never sees provider response shapes. Only the Ollama adapter is implemented in this version;
 * other provider types are declared in the schema but throw until V2.0 delivers them.
 */
import { findLlmModel, findLlmProvider, parseLlmTask, readLlmConfig, resolveLlmCapabilities, resolveLlmModelRef } from './config';
import { createOllamaAdapter } from './ollama-adapter';
import { assertMessagesTrustworthy, LlmTrustError } from '../content-trust';
import { auditEvent } from '../audit';
import { assertBudgetAllows, finalizeCall } from '../cost-ledger';
import type { LlmAdapter, LlmCapability, LlmConfig, LlmGateway, LlmGenerateInput, LlmProviderType, LlmResult } from './types';

export type LlmGatewayDeps = { fetch?: typeof fetch };

export const DEFAULT_LLM_TIMEOUT_MS = 600_000;

/**
 * Builds a gateway for the given config (default: env via readLlmConfig). `deps.fetch` lets tests
 * inject a fixture fetch; production uses the global fetch. Prompt/response bodies are never
 * logged here.
 */
export function createLlmGateway(config: LlmConfig = readLlmConfig(), deps: LlmGatewayDeps = {}): LlmGateway {
  const adapters = new Map<LlmProviderType, LlmAdapter>([
    ['ollama', createOllamaAdapter({ fetch: deps.fetch })],
  ]);
  return {
    async generate<T = unknown>(input: LlmGenerateInput): Promise<LlmResult<T>> {
      // #368 execution-layer check: external material may only travel as user
      // data; a system-role message carrying an untrusted block never leaves.
      try {
        assertMessagesTrustworthy(input.messages);
      } catch (error) {
        if (error instanceof LlmTrustError) {
          auditEvent({ operation: `llm.generate:${input.task}`, decision: 'llm_request_rejected', reason: error.code, source: 'llm-gateway' });
        }
        throw error;
      }
      const task = parseLlmTask(input.task);
      const modelRef = resolveLlmModelRef(config, input.model);
      const provider = findLlmProvider(config, modelRef.providerId);
      const modelDefinition = findLlmModel(config, modelRef.providerId, modelRef.model);
      const adapter = adapters.get(provider.type);
      if (!adapter) throw new Error(`Provider 类型尚未在本版本实现：${provider.type}`);
      const timeoutMs = input.timeoutMs ?? DEFAULT_LLM_TIMEOUT_MS;
      // #347 挂账：准入（读花费+授权+写 pending 占位）发生在任何上游请求之前；
      // BudgetExceededError（402/409）原样上抛，不包装、不重试。
      const callId = input.billing
        ? (await assertBudgetAllows({
            projectId: input.billing.projectId,
            provider: provider.id,
            model: modelRef.model,
            stage: input.billing.stage ?? String(task),
            taskId: input.billing.taskId,
          })).callId
        : undefined;
      let result: LlmResult<T>;
      try {
        result = await adapter.generate<T>(
          { ...input, task, model: modelRef, timeoutMs },
          { provider, signal: new AbortController().signal },
        );
      } catch (error) {
        if (callId) await finalizeCall(callId, { outcome: 'failed' }).catch(warn => console.warn('[cost-ledger] finalize failed:', warn));
        throw error;
      }
      if (callId) {
        await finalizeCall(callId, {
          outcome: 'ok',
          tokenIn: result.usage?.inputTokens ?? null,
          tokenOut: result.usage?.outputTokens ?? null,
          durationMs: result.latencyMs ?? null,
        }).catch(warn => console.warn('[cost-ledger] finalize failed:', warn));
      }
      return { ...result, model: modelDefinition.model, providerId: provider.id, latencyMs: result.latencyMs };
    },
    capabilities(providerId: string, model: string): LlmCapability[] {
      // Validate provider/model first so an unknown pair fails loudly instead of returning [].
      findLlmProvider(config, providerId);
      findLlmModel(config, providerId, model);
      return resolveLlmCapabilities(config, providerId, model);
    },
  };
}
