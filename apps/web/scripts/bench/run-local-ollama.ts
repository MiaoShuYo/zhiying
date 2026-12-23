/**
 * #372 P2 末尾：本地 Ollama 真模型实跑（Chief 成本口径：仅本地 Ollama、固定 30 条 × 2 配置 × 各 1 次；不调在线付费、不多轮重跑）。
 * 用法（v195 工作树根目录）：pnpm exec tsx --tsconfig apps/web/tsconfig.json apps/web/scripts/bench/run-local-ollama.ts
 * 环境变量：OLLAMA_BASE_URL（默认 http://127.0.0.1:11434）、BENCH_STORAGE（默认 <repo>/data/benchmarks）、QA_EVIDENCE（默认主仓 data/tmp/v195-qa/372）
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  compareRuns, comparisonToMarkdown, freshDatasetV1, runBenchmark, writeComparison,
  type BenchConfig, type BenchGenerateInput, type BenchGenerator, type GeneratorResult, type RunArtifacts,
} from '../../src/lib/bench/index';

const OLLAMA = (process.env.OLLAMA_BASE_URL ?? 'http://127.0.0.1:11434').replace(/\/+$/, '');
const REPO_ROOT = process.cwd();
const EVIDENCE = process.env.QA_EVIDENCE ?? 'D:\\Project\\项目\\M2V\\data\\tmp\\v195-qa\\372';
const STORAGE = process.env.BENCH_STORAGE ?? join(REPO_ROOT, 'data', 'benchmarks');
const MODEL_A = 'qwen3:4b-instruct-2507-q4_K_M';
const MODEL_B = 'qwen3:4b';
const DATASET = freshDatasetV1();
const DS_TAG = `ds${DATASET.datasetVersion}`; // 版本化 runId，避免覆盖旧版本实跑证据
const RUN_A = `run-ollama-qwen3-4b-instruct-${DS_TAG}`;
const RUN_B = `run-ollama-qwen3-4b-${DS_TAG}`;
const PROMPT_V1 = '你是严谨的中文知识助手。请严格按材料与要求作答，直接输出最终答案，不要输出与题目无关的内容。若题目要求输出 JSON，只输出一个合法 JSON 对象，不要加代码围栏或解释。\n\n题目：\n{{input}}';
const PARAMS = { temperature: 0, topP: 1, numCtx: 4096, maxTokens: 512, timeoutMs: 120000, seed: 42 };

function summaryOf(label: string, artifacts: RunArtifacts): string[] {
  const r = artifacts.report;
  return [
    `[${label}] runId=${r.runId} status=${r.status} gate=${r.gate.verdict} human=${r.evaluators.human.status} seedSupported=${String(artifacts.manifest.seedSupported)} dataset=${r.datasetVersion}`,
    `[${label}] structurePassRate=${r.metrics.structurePassRate.value} (n=${r.metrics.structurePassRate.n}, unknown=${r.metrics.structurePassRate.unknown}) sourceFidelity=${r.metrics.sourceFidelity.value} omissionRate=${r.metrics.omissionRate.value}`,
    `[${label}] knownErrorRecall=${r.metrics.knownErrorRecall.value} falseAlarmRate=${r.metrics.falseAlarmRate.value} inferP50=${r.metrics.latency.inferMsP50} inferP95=${r.metrics.latency.inferMsP95} loadMs=${r.metrics.latency.loadMs} tokensMedian=${r.metrics.resources.totalTokensMedian} costUsd=${r.metrics.resources.costUsd}`,
    `[${label}] failedSamples=${JSON.stringify(r.failedSamples)}`,
    `[${label}] gateFailures=${JSON.stringify(r.gate.failures)} inconclusive=${JSON.stringify(r.gate.inconclusive)}`,
  ];
}

async function main(): Promise<void> {
  mkdirSync(EVIDENCE, { recursive: true });
  const tagsResp = await fetch(`${OLLAMA}/api/tags`, { signal: AbortSignal.timeout(5000) });
  const tags = (await tagsResp.json()) as { models?: Array<{ name?: string }> };
  const names = (tags.models ?? []).map(m => m.name ?? '');
  if (!names.includes(MODEL_A) || !names.includes(MODEL_B)) throw new Error(`本地 Ollama 缺少所需模型：${names.join(', ')}`);
  let ollamaVersion = 'unknown';
  try { const v = (await (await fetch(`${OLLAMA}/api/version`, { signal: AbortSignal.timeout(5000) })).json()) as { version?: string }; ollamaVersion = v.version ?? 'unknown'; } catch { /* unknown */ }

  // 跑前成本读数：本地 Ollama 无账单 → estimated 0（#347 裁决口径），不调用任何在线付费 Provider
  const costReading = {
    recordedAt: new Date().toISOString(),
    provider: 'ollama-local', endpoint: OLLAMA, ollamaVersion, datasetVersion: DATASET.datasetVersion,
    billing: 'none', estimatedCostUsd: 0, basis: '本机推理，无账单',
    scope: '固定数据集 v1 30 条 × 2 配置 × 各 1 次（本地 Ollama；10 条校准金标样本不调用模型，实际模型调用 20 条/配置）',
    onlinePaidCalls: 0,
  };
  writeFileSync(join(EVIDENCE, `cost-reading-${DATASET.datasetVersion}.json`), `${JSON.stringify(costReading, null, 2)}\n`, 'utf8');
  console.log('COST_READING ' + JSON.stringify(costReading));

  async function unload(model: string): Promise<void> {
    try { await fetch(`${OLLAMA}/api/generate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model, keep_alive: 0 }), signal: AbortSignal.timeout(30000) }); } catch { /* unload best-effort */ }
  }

  function makeOllamaGenerator(): BenchGenerator {
    return async ({ prompt, config }: BenchGenerateInput): Promise<GeneratorResult> => {
      const model = config.model;
      const started = Date.now();
      let response: Response;
      try {
        response = await fetch(`${OLLAMA}/api/chat`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            model, stream: false, think: false,
            messages: [{ role: 'user', content: prompt }],
            options: { temperature: config.params.temperature, top_p: config.params.topP, num_ctx: config.params.numCtx, num_predict: config.params.maxTokens, seed: config.params.seed },
            keep_alive: '10m',
          }),
          signal: AbortSignal.timeout(config.params.timeoutMs ?? 120000),
        });
      } catch (error) {
        const name = error instanceof Error ? error.name : '';
        return { error: name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'unavailable', errorMessage: error instanceof Error ? error.message : String(error) };
      }
      if (!response.ok) return { error: 'error', errorMessage: `Ollama HTTP ${response.status}` };
      const data = (await response.json()) as { message?: { content?: string }; prompt_eval_count?: number; eval_count?: number; total_duration?: number; load_duration?: number };
      const ns = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);
      const loadNs = ns(data.load_duration); const totalNs = ns(data.total_duration);
      const loadMs = loadNs === null ? null : Math.round(loadNs / 1e6);
      const latencyMs = totalNs === null ? (Date.now() - started) : Math.max(0, Math.round((totalNs - (loadNs ?? 0)) / 1e6));
      const promptTokens = typeof data.prompt_eval_count === 'number' ? data.prompt_eval_count : null;
      const evalTokens = typeof data.eval_count === 'number' ? data.eval_count : null;
      return {
        text: typeof data.message?.content === 'string' ? data.message.content : '',
        latencyMs, loadMs,
        usage: { promptTokens, evalTokens, totalTokens: promptTokens !== null && evalTokens !== null ? promptTokens + evalTokens : null },
        seedSupported: true,
      };
    };
  }

  const cfgA: BenchConfig = {
    configId: 'ollama-qwen3-4b-instruct', configType: 'model', label: 'Ollama qwen3:4b-instruct-2507-q4_K_M + 提示词 v1',
    provider: 'ollama-local', providerVersion: ollamaVersion, model: MODEL_A, modelVersion: '2507-q4_K_M', modelDigest: 'unknown', quantization: 'q4_K_M',
    promptId: 'bench-zh-direct', promptVersion: '1', promptTemplate: PROMPT_V1, params: PARAMS, cacheState: 'cold',
  };
  const cfgB: BenchConfig = {
    configId: 'ollama-qwen3-4b', configType: 'model', label: 'Ollama qwen3:4b + 提示词 v1',
    provider: 'ollama-local', providerVersion: ollamaVersion, model: MODEL_B, modelVersion: 'unknown', modelDigest: 'unknown', quantization: 'unknown',
    promptId: 'bench-zh-direct', promptVersion: '1', promptTemplate: PROMPT_V1, params: PARAMS, cacheState: 'cold',
  };

  const dataset = DATASET;
  const generate = makeOllamaGenerator();

  await unload(cfgA.model);
  // 人工复核门开启（Chief 口径：未录人工评分则门禁必须如实 inconclusive/pending_review，不得报 pass）
  const a = await runBenchmark({ dataset, config: cfgA, generate, runId: RUN_A, storageDir: STORAGE, hardware: { gpu: 'unknown' }, thresholds: { humanReviewMinCoverage: 1 } });
  console.log(`DATASET version=${dataset.datasetVersion}`);
  for (const line of summaryOf('A-instruct', a)) console.log(line);

  await unload(cfgB.model);
  const b = await runBenchmark({ dataset, config: cfgB, generate, runId: RUN_B, storageDir: STORAGE, hardware: { gpu: 'unknown' }, thresholds: { humanReviewMinCoverage: 1 } });
  for (const line of summaryOf('B-qwen3-4b', b)) console.log(line);

  const comparison = compareRuns({ baseline: { manifest: a.manifest, report: a.report, results: a.results }, candidates: [{ manifest: b.manifest, report: b.report, results: b.results }], options: { compareId: `cmp-ollama-instruct-vs-qwen3-4b-${DS_TAG}` } });
  const paths = await writeComparison(comparison, STORAGE);
  console.log('COMPARISON_VERDICT ' + comparison.verdict);
  const cand = comparison.candidates[0]!;
  console.log('COMPARISON_QUALITY ' + cand.qualityVerdict + ' latencyComparable=' + String(cand.latencyComparable));
  for (const m of cand.metrics) console.log(`  METRIC ${m.metric} base=${m.baseline} cand=${m.candidate} delta=${m.delta} status=${m.status}`);
  console.log('COMPARISON_REGRESSIONS ' + JSON.stringify(cand.regressions));
  console.log('COMPARISON_IMPROVEMENTS ' + JSON.stringify(cand.improvements));
  console.log('COMPARISON_STILL_FAILING ' + JSON.stringify(cand.stillFailing.map(s => s.sampleId + ':' + s.kinds.join('/'))));

  // 证据副本 → data/tmp/v195-qa/372
  const ev = join(EVIDENCE, `real-run-v${DATASET.datasetVersion}`);
  mkdirSync(ev, { recursive: true });
  for (const [name, artifacts] of [[RUN_A, a], [RUN_B, b]] as const) {
    const runDir = join(STORAGE, 'runs', name);
    writeFileSync(join(ev, `${name}-report.json`), JSON.stringify(artifacts.report, null, 2), 'utf8');
    writeFileSync(join(ev, `${name}-manifest.json`), JSON.stringify(artifacts.manifest, null, 2), 'utf8');
    if (existsSync(join(runDir, 'report.md'))) writeFileSync(join(ev, `${name}-report.md`), (await import('node:fs')).readFileSync(join(runDir, 'report.md'), 'utf8'), 'utf8');
  }
  writeFileSync(join(ev, 'comparison.json'), JSON.stringify(comparison, null, 2), 'utf8');
  writeFileSync(join(ev, 'comparison.md'), comparisonToMarkdown(comparison), 'utf8');
  console.log('EVIDENCE_DIR ' + ev);
  console.log('STORAGE_DIR ' + STORAGE);
  console.log('COMPARISON_FILES ' + paths.jsonPath + ' | ' + paths.mdPath);
}

main().catch(error => { console.error('REAL_RUN_FAILED', error); process.exit(1); });
