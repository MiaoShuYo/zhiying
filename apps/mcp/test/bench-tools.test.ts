/**
 * #372 P3 QA：基准库 MCP 工具按 #455 给档 + 令牌档位矩阵 + 无 delete 档工具/无确认门。
 * 只读/导出档：仅能读数据集/状态/报告/对比/阈值表；不能触发运行、取消、续跑、录评分、改阈值。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { TOOLS } from '../src/registry.js';
import { capabilityOf, type Capability } from '../src/permissions.js';
import { callTool } from '../src/server.js';
import { createTokenGuard } from '../src/auth.js';
import { ERROR_CODES } from '../src/result.js';
import { context, json, recordingFetch, registryWithToken } from './helpers.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const MCP_ROOT = resolve(HERE, '..');
const BASELINE_PATH = join(MCP_ROOT, 'contract-baseline.json');

const EXPECTED: Record<string, Capability> = {
  zhiying_bench_datasets: 'read',
  zhiying_bench_dataset_get: 'read',
  zhiying_bench_run_status: 'read',
  zhiying_bench_report: 'read',
  zhiying_bench_compare: 'read',
  zhiying_bench_gates_get: 'read',
  zhiying_bench_run: 'execute',
  zhiying_bench_cancel: 'execute',
  zhiying_bench_resume: 'execute',
  zhiying_bench_rate: 'write',
  zhiying_bench_gates: 'write',
};

const READ_ARGS: Record<string, Record<string, unknown>> = {
  zhiying_bench_datasets: {},
  zhiying_bench_dataset_get: { datasetVersion: '1.1.0' },
  zhiying_bench_run_status: { runId: 'run-qa-1' },
  zhiying_bench_report: { runId: 'run-qa-1', format: 'md' },
  zhiying_bench_compare: { baselineRunId: 'run-qa-a', candidateRunIds: ['run-qa-b'] },
  zhiying_bench_gates_get: { version: '1.0.0' },
};

const WRITE_ARGS: Record<string, Record<string, unknown>> = {
  zhiying_bench_run: { model: 'qwen3:4b', runId: 'run-qa-mcp' },
  zhiying_bench_cancel: { runId: 'run-qa-1' },
  zhiying_bench_resume: { runId: 'run-qa-1' },
  zhiying_bench_rate: {
    runId: 'run-qa-1', sampleId: 'td-004', evaluatorKind: 'human', evaluatorId: 'qa-rater',
    scores: { fidelity: 5, omission: 5, readability: 5 }, note: 'QA',
  },
  zhiying_bench_gates: { version: 'qa-mcp-gate', thresholds: { humanReviewMinCoverage: 1, conflictThreshold: 1 } },
};

function session(token: string, overrides: Parameters<typeof registryWithToken>[1] = {}) {
  const registry = registryWithToken(token, overrides);
  const recorder = recordingFetch(() => json({ ok: true }));
  const guard = createTokenGuard(token);
  const ctx = context(recorder, token, 5_000, undefined, registry);
  const run = (name: string, args: Record<string, unknown> = {}) => callTool(ctx, guard, token, name, args);
  return { run, recorder };
}

test('#372-P3 MCP-01 工具注册与档位：11 个工具按 #455 分类，无 delete 档工具、无 sensitive 确认门；契约基线已登记', () => {
  const baseline = JSON.parse(readFileSync(BASELINE_PATH, 'utf8')) as { tools: Array<{ name: string; capability: string; sensitive: boolean }> };
  const benchTools = TOOLS.filter(tool => tool.name.startsWith('zhiying_bench_'));
  assert.equal(benchTools.length, Object.keys(EXPECTED).length, '基准库工具数量');
  for (const [name, capability] of Object.entries(EXPECTED)) {
    const tool = benchTools.find(t => t.name === name);
    assert.ok(tool, `缺少工具 ${name}`);
    assert.equal(capabilityOf(tool!), capability, `${name} 档位`);
    assert.ok(!tool!.sensitive, `${name} 不得设置 sensitive/确认门（否则按 #455 不变量归 delete 档）`);
    assert.ok(tool!.description.length >= 10 && /[一-鿿]/.test(tool!.description), `${name} 需要中文描述`);
    const entry = baseline.tools.find(t => t.name === name);
    assert.ok(entry, `contract-baseline.json 未登记 ${name}`);
    assert.equal(entry!.capability, capability);
    assert.equal(entry!.sensitive, false);
  }
  assert.equal(benchTools.filter(tool => capabilityOf(tool) === 'delete').length, 0, '不设 delete 档工具');
  assert.equal(findBenchTool('zhiying_bench_delete'), undefined);
});

function findBenchTool(name: string) {
  return TOOLS.find(tool => tool.name === name && tool.name.startsWith('zhiying_bench_'));
}

test('#372-P3 MCP-02 readonly 档：可读数据集/状态/报告/对比/阈值表；不能 run/cancel/resume/rate/gates(PUT)', async () => {
  const { run, recorder } = session('tok-bench-ro', { tier: 'readonly' });
  for (const [name, args] of Object.entries(READ_ARGS)) {
    const result = await run(name, args);
    assert.equal(result.ok, true, `${name} 应允许只读调用：${JSON.stringify(result.ok ? {} : result.error)}`);
  }
  assert.equal(recorder.calls.length, 6, '只读工具应各自发出 1 次上游请求');
  const urls = recorder.calls.map(c => `${c.method} ${new URL(c.url).pathname}${new URL(c.url).search}`);
  assert.ok(urls.includes('GET /api/bench/datasets'));
  assert.ok(urls.includes('GET /api/bench/datasets/1.1.0'));
  assert.ok(urls.includes('GET /api/bench/runs/run-qa-1'));
  assert.ok(urls.includes('GET /api/bench/runs/run-qa-1/report?format=md'));
  assert.ok(urls.includes('POST /api/bench/compare'));
  assert.ok(urls.includes('GET /api/bench/gates?version=1.0.0'));
  const compareCall = recorder.calls.find(c => new URL(c.url).pathname === '/api/bench/compare')!;
  assert.deepEqual(JSON.parse(compareCall.body!), { baselineRunId: 'run-qa-a', candidateRunIds: ['run-qa-b'] });

  const before = recorder.calls.length;
  for (const [name, args] of Object.entries(WRITE_ARGS)) {
    const result = await run(name, args);
    assert.equal(result.ok, false, `readonly 不得调用 ${name}`);
    assert.ok(!result.ok && result.error.code === ERROR_CODES.forbidden, `${name} 应返回 forbidden`);
    assert.ok(!result.ok && result.error.message.includes('readonly'));
    assert.ok(!result.ok && (result.error.details as { requiredTier?: string }).requiredTier === 'readwrite');
  }
  assert.equal(recorder.calls.length, before, '被拒调用不得发往上游');
});

test('#372-P3 MCP-03 export 档：同样不得执行/写入；readwrite 与 destructive 档可执行/写入且无需确认令牌', async () => {
  const exp = session('tok-bench-export', { tier: 'export' });
  for (const [name, args] of Object.entries(WRITE_ARGS)) {
    const result = await exp.run(name, args);
    assert.equal(result.ok, false, `export 不得调用 ${name}`);
    assert.ok(!result.ok && result.error.code === ERROR_CODES.forbidden);
  }
  assert.equal(exp.recorder.calls.length, 0, 'export 被拒后零上游请求');
  for (const [name, args] of Object.entries(READ_ARGS)) {
    assert.equal((await exp.run(name, args)).ok, true, `export 应可读 ${name}`);
  }

  for (const tier of ['readwrite', 'destructive'] as const) {
    const { run, recorder } = session(`tok-bench-${tier}`, { tier });
    for (const [name, args] of Object.entries({ ...READ_ARGS, ...WRITE_ARGS })) {
      const result = await run(name, args);
      assert.equal(result.ok, true, `${tier} 应可调用 ${name}：${JSON.stringify(result.ok ? {} : result.error)}`);
    }
    const calls = recorder.calls.map(c => `${c.method} ${new URL(c.url).pathname}`);
    assert.ok(calls.includes('POST /api/bench/runs'));
    assert.ok(calls.includes('POST /api/bench/runs/run-qa-1/cancel'));
    assert.ok(calls.includes('POST /api/bench/runs/run-qa-1/resume'));
    assert.ok(calls.includes('POST /api/bench/ratings'));
    assert.ok(calls.includes('PUT /api/bench/gates'));
    assert.ok(!calls.some(c => c.startsWith('DELETE ')), '基准库工具不得发出 DELETE');
    assert.equal(recorder.calls.length, 11, '每个基准工具恰好 1 次上游请求');
    const runCall = recorder.calls.find(c => new URL(c.url).pathname === '/api/bench/runs')!;
    assert.deepEqual(JSON.parse(runCall.body!), { model: 'qwen3:4b', runId: 'run-qa-mcp' });
    const rateCall = recorder.calls.find(c => new URL(c.url).pathname === '/api/bench/ratings')!;
    const rateBody = JSON.parse(rateCall.body!);
    assert.deepEqual(rateBody.evaluator, { kind: 'human', id: 'qa-rater' });
    assert.deepEqual(rateBody.scores, { fidelity: 5, omission: 5, readability: 5 });
    const gateCall = recorder.calls.find(c => c.method === 'PUT')!;
    assert.deepEqual(JSON.parse(gateCall.body!), { version: 'qa-mcp-gate', thresholds: { humanReviewMinCoverage: 1, conflictThreshold: 1 } });
  }
});

test('#372-P3 MCP-04 参数校验先于上游：缺 model / 非法 format / 非法 evaluatorKind / 空候选均被拒且零调用', async () => {
  const { run, recorder } = session('tok-bench-rw', { tier: 'readwrite' });
  for (const [name, args] of [
    ['zhiying_bench_run', {}],
    ['zhiying_bench_report', { runId: 'run-qa-1', format: 'pdf' }],
    ['zhiying_bench_compare', { baselineRunId: 'run-qa-a', candidateRunIds: [] }],
    ['zhiying_bench_rate', { runId: 'run-qa-1', sampleId: 'td-004', evaluatorKind: 'rule', evaluatorId: 'r', scores: { fidelity: 5 } }],
    ['zhiying_bench_gates', { version: 'qa-1' }],
  ] as const) {
    const result = await run(name, args as Record<string, unknown>);
    assert.equal(result.ok, false, `${name} 非法参数应被拒`);
    assert.ok(!result.ok && result.error.code === ERROR_CODES.invalidArguments, `${name} → ${result.ok ? '' : result.error.code}`);
  }
  assert.equal(recorder.calls.length, 0, '参数校验失败不得调用上游');
});
