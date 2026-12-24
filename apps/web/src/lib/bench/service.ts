/**
 * #372 基准库应用服务（P3）：Web API / CLI / MCP 共用的同一套业务逻辑。
 * - 数据集：内置版本化数据集（当前 v1.1.0，30 条）
 * - 运行：校验配置 → 写 running manifest → 后台执行（本地 Ollama）→ 落盘报告；支持取消、中断后续跑
 * - 报告/对比：同一份 report.json / comparison 口径；对比纯计算无落盘副作用
 * - 评分：校验 + 原子落盘 + 重算报告（人工复核门即时生效，未覆盖/未仲裁仍 pending_review 不报 pass）
 * - 阈值表：版本化保存（PUT 写 <storage>/gates/<version>.json）
 * 权限档位由 MCP registry/permissions 决定；本层只做输入校验与存储边界。
 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { BenchConfig, BenchConfigType, BenchDataset, BenchGenerator, BenchParams } from './types';
import { categoryCoverage, datasetHash, errorTypeCoverage } from './dataset';
import { freshDatasetV1 } from './datasets/v1';
import { BenchError } from './errors';
import { DEFAULT_BENCH_PROMPT_V1, isLocalOllamaUrl, makeOllamaGenerator } from './ollama';
import { BenchCompareError, compareRuns, comparisonToMarkdown, type ComparisonReport } from './compare';
import { summarizeHumanReview, summarizeModelEval, validateRating, type BenchRating } from './ratings';
import {
  DEFAULT_GATE_VERSION, DEFAULT_THRESHOLDS, buildManifest, buildReport, configHash, reportToMarkdown, runBenchmark,
  type GateThresholds, type RunArtifacts, type RunManifest, type RunOptions, type RunReport,
} from './runner';
import {
  GATE_VERSION_PATTERN, RUN_ID_PATTERN, assertRunId, listStoredRuns, loadGate, loadRatings, readRunSnapshot,
  resolveBenchStorageDir, runDirOf, saveGate, saveRatings, writeAtomic, writeAtomicJson, type StoredGate, type StoredRunSummary,
} from './store';

export type RunViewStatus = RunManifest['status'] | 'interrupted';

export type BenchDatasetSummary = {
  datasetVersion: string;
  name: string;
  description: string;
  sampleCount: number;
  datasetHash: string;
  createdAt: string;
  categories: Record<string, number>;
  errorTypes: Record<string, number>;
  changelog: string[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function datasetSummary(dataset: BenchDataset): BenchDatasetSummary {
  return {
    datasetVersion: dataset.datasetVersion,
    name: dataset.name,
    description: dataset.description,
    sampleCount: dataset.samples.length,
    datasetHash: datasetHash(dataset),
    createdAt: dataset.createdAt,
    categories: categoryCoverage(dataset) as unknown as Record<string, number>,
    errorTypes: errorTypeCoverage(dataset) as unknown as Record<string, number>,
    changelog: dataset.changelog ?? [],
  };
}

// ---------------------------------------------------------------------------
// 数据集
// ---------------------------------------------------------------------------

export function listBenchDatasets(): { current: string; datasets: BenchDatasetSummary[] } {
  const dataset = freshDatasetV1();
  return { current: dataset.datasetVersion, datasets: [datasetSummary(dataset)] };
}

export function getBenchDataset(versionInput: unknown): { dataset: BenchDataset; datasetHash: string; summary: BenchDatasetSummary } {
  const version = typeof versionInput === 'string' ? versionInput : '';
  const dataset = freshDatasetV1();
  if (version !== dataset.datasetVersion) {
    throw new BenchError(404, 'dataset_not_found', `数据集版本不存在：${version || '(空)'}（当前可用：${dataset.datasetVersion}）`);
  }
  return { dataset, datasetHash: datasetHash(dataset), summary: datasetSummary(dataset) };
}

// ---------------------------------------------------------------------------
// 参数/配置校验
// ---------------------------------------------------------------------------

const PARAM_KEYS = ['temperature', 'topP', 'topK', 'numCtx', 'maxTokens', 'timeoutMs', 'seed'] as const;

export function validateBenchParams(input: unknown): BenchParams {
  if (input === undefined || input === null) return {};
  if (!isRecord(input)) throw new BenchError(400, 'invalid_config', 'params 必须是对象');
  for (const key of Object.keys(input)) {
    if (!(PARAM_KEYS as readonly string[]).includes(key)) {
      throw new BenchError(400, 'invalid_config', `未知参数：${key}（允许：${PARAM_KEYS.join('、')}）`);
    }
  }
  const result: BenchParams = {};
  const bounded = (key: string, value: unknown, min: number, max: number, integer = false): number => {
    if (typeof value !== 'number' || !Number.isFinite(value)) throw new BenchError(400, 'invalid_config', `参数 ${key} 必须是有限数字`);
    if (integer && !Number.isInteger(value)) throw new BenchError(400, 'invalid_config', `参数 ${key} 必须是整数`);
    if (value < min || value > max) throw new BenchError(400, 'invalid_config', `参数 ${key}=${value} 越界（允许 ${min}–${max}）`);
    return value;
  };
  if (input.temperature !== undefined) result.temperature = bounded('temperature', input.temperature, 0, 2);
  if (input.topP !== undefined) result.topP = bounded('topP', input.topP, 0, 1);
  if (input.topK !== undefined) result.topK = bounded('topK', input.topK, 0, 1000, true);
  if (input.numCtx !== undefined) result.numCtx = bounded('numCtx', input.numCtx, 128, 131072, true);
  if (input.maxTokens !== undefined) result.maxTokens = bounded('maxTokens', input.maxTokens, 1, 32768, true);
  if (input.timeoutMs !== undefined) result.timeoutMs = bounded('timeoutMs', input.timeoutMs, 1000, 600000, true);
  if (input.seed !== undefined) {
    if (input.seed === null) result.seed = null;
    else result.seed = bounded('seed', input.seed, -2147483648, 2147483647, true);
  }
  return result;
}

const DEFAULT_BENCH_PARAMS: BenchParams = { temperature: 0, topP: 1, numCtx: 4096, maxTokens: 512, timeoutMs: 120000, seed: 42 };

export type BenchRunDeps = {
  storageDir?: string;
  generator?: BenchGenerator;
  fetchImpl?: typeof fetch;
  now?: () => Date;
};

export type BenchRunRequest = {
  runId: string;
  dataset: BenchDataset;
  config: BenchConfig;
  thresholds: GateThresholds;
  gateVersion: string;
  baseUrl: string;
};

function parseRunRequest(input: unknown, _storageDir: string, now: () => Date): BenchRunRequest {
  if (!isRecord(input)) throw new BenchError(400, 'invalid_config', '请求体必须是 JSON 对象');
  const dataset = freshDatasetV1();
  if (input.datasetVersion !== undefined && input.datasetVersion !== dataset.datasetVersion) {
    throw new BenchError(400, 'invalid_dataset', `未知数据集版本：${String(input.datasetVersion)}（当前可用：${dataset.datasetVersion}）`);
  }
  const model = typeof input.model === 'string' ? input.model.trim() : '';
  if (!model || model.length > 200 || !/^[A-Za-z0-9][A-Za-z0-9._:\/-]*$/.test(model)) {
    throw new BenchError(400, 'invalid_config', 'model 必填：字母数字开头，仅允许字母、数字、点、冒号、下划线、斜杠、连字符（最长 200）');
  }
  const provider = input.provider === undefined ? 'ollama-local' : input.provider;
  if (provider !== 'ollama-local') {
    throw new BenchError(400, 'invalid_config', '仅支持本地 Ollama（provider=ollama-local）；不接在线付费 Provider');
  }
  const promptId = input.promptId === undefined ? 'bench-zh-direct' : input.promptId;
  if (typeof promptId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/.test(promptId)) {
    throw new BenchError(400, 'invalid_config', 'promptId 非法：字母数字开头，仅允许字母、数字、点、下划线、连字符（最长 81）');
  }
  const promptVersion = input.promptVersion === undefined ? '1' : String(input.promptVersion);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,40}$/.test(promptVersion)) {
    throw new BenchError(400, 'invalid_config', 'promptVersion 非法：字母数字开头，仅允许字母、数字、点、下划线、连字符（最长 41）');
  }
  const promptTemplate = input.promptTemplate === undefined ? DEFAULT_BENCH_PROMPT_V1 : input.promptTemplate;
  if (typeof promptTemplate !== 'string' || promptTemplate.length === 0 || promptTemplate.length > 20000 || !promptTemplate.includes('{{input}}')) {
    throw new BenchError(400, 'invalid_config', 'promptTemplate 必须是包含 {{input}} 占位符的字符串（1–20000 字符）');
  }
  const cacheState = input.cacheState === undefined ? 'cold' : input.cacheState;
  if (cacheState !== 'cold' && cacheState !== 'warm') {
    throw new BenchError(400, 'invalid_config', 'cacheState 只能是 cold 或 warm');
  }
  const configType: BenchConfigType = input.configType === undefined ? 'model' : input.configType as BenchConfigType;
  if (configType !== 'model' && configType !== 'prompt' && configType !== 'params') {
    throw new BenchError(400, 'invalid_config', 'configType 只能是 model / prompt / params');
  }
  if (input.repeats !== undefined) {
    if (typeof input.repeats !== 'number' || !Number.isInteger(input.repeats) || input.repeats < 1) {
      throw new BenchError(400, 'invalid_repeats', 'repeats 必须是正整数');
    }
    if (input.repeats !== 1) {
      throw new BenchError(400, 'invalid_repeats', '当前单次运行 repeats 仅支持 1；多次重复请分别起 run（同配置同 seed 可重复）');
    }
  }
  const rawBaseUrl = typeof input.baseUrl === 'string' && input.baseUrl.trim() ? input.baseUrl.trim() : (process.env.OLLAMA_BASE_URL?.trim() || 'http://127.0.0.1:11434');
  if (!isLocalOllamaUrl(rawBaseUrl)) {
    throw new BenchError(400, 'invalid_base_url', 'Ollama 端点仅允许本机回环地址（127.0.0.1 / localhost / ::1）；不接在线付费服务');
  }
  const baseUrl = rawBaseUrl.replace(/\/+$/, '');
  const params: BenchParams = { ...DEFAULT_BENCH_PARAMS, ...validateBenchParams(input.params) };
  const configIdRaw = typeof input.configId === 'string' && input.configId.trim()
    ? input.configId.trim()
    : `${provider}-${model.replace(/[^A-Za-z0-9._-]+/g, '-')}-${promptId}-v${promptVersion}-${cacheState}`;
  if (configIdRaw.length > 160) throw new BenchError(400, 'invalid_config', 'configId 过长（最长 160）');
  const config: BenchConfig = {
    configId: configIdRaw,
    configType,
    ...(typeof input.label === 'string' && input.label.trim() ? { label: input.label.trim().slice(0, 200) } : {}),
    provider: 'ollama-local',
    model,
    promptId,
    promptVersion,
    promptTemplate,
    params,
    cacheState,
  };
  let runId: string;
  if (input.runId !== undefined) {
    runId = assertRunId(input.runId);
  } else {
    const stamp = now().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
    runId = `run-${stamp}-${configHash(config).slice('sha256:'.length, 'sha256:'.length + 8)}`;
  }
  if (!RUN_ID_PATTERN.test(runId)) throw new BenchError(400, 'invalid_run_id', 'runId 非法');
  return { runId, dataset, config, thresholds: { ...DEFAULT_THRESHOLDS }, gateVersion: DEFAULT_GATE_VERSION, baseUrl };
}

// ---------------------------------------------------------------------------
// 运行：后台任务注册表（进程内取消/进度）
// ---------------------------------------------------------------------------

type BenchJob = {
  runId: string;
  controller: AbortController;
  completed: number;
  total: number;
  done: Promise<RunArtifacts>;
};

const jobs = new Map<string, BenchJob>();

/** 仅供测试：查询/清空本进程在跑任务（模拟进程重启时清空注册表，磁盘产物保留）。 */
export function __benchJobsForTest(): { activeRunIds: string[]; simulateRestart: () => void } {
  return {
    activeRunIds: [...jobs.keys()],
    simulateRestart: () => { jobs.clear(); },
  };
}

async function updateManifest(dir: string, manifest: RunManifest): Promise<void> {
  await writeAtomicJson(join(dir, 'manifest.json'), manifest);
}

async function launchRun(options: RunOptions, initialManifest: RunManifest, storageDir: string, now: () => Date): Promise<BenchJob> {
  const runId = initialManifest.runId;
  const dir = runDirOf(storageDir, runId);
  const controller = new AbortController();
  const job: BenchJob = {
    runId,
    controller,
    completed: 0,
    total: options.dataset.samples.length,
    done: Promise.resolve({} as RunArtifacts),
  };
  const done = runBenchmark({
    ...options,
    runId,
    storageDir,
    signal: controller.signal,
    onSample: (completed, total) => { job.completed = completed; job.total = total; },
  }).catch(async (error) => {
    try {
      await updateManifest(dir, { ...initialManifest, status: 'failed', endedAt: now().toISOString() });
    } catch { /* best effort */ }
    throw error;
  }).finally(() => {
    jobs.delete(runId);
  });
  job.done = done;
  jobs.set(runId, job);
  done.catch(() => { /* 由轮询方/调用方读取 failed manifest；避免未处理拒绝 */ });
  return job;
}

/**
 * 创建并后台执行基准运行（会调用本地 Ollama：execute 类）。
 * 返回时 running manifest 已落盘；完成后 report.json/report.md/results.jsonl 原子落盘。
 */
export async function startBenchRun(input: unknown, deps: BenchRunDeps = {}): Promise<{ runId: string; status: 'running'; statusUrl: string; manifest: RunManifest; done: Promise<RunArtifacts> }> {
  const storageDir = deps.storageDir ?? resolveBenchStorageDir();
  const now = deps.now ?? (() => new Date());
  const request = parseRunRequest(input, storageDir, now);
  let gateVersion = request.gateVersion;
  let thresholds = request.thresholds;
  const raw = input as Record<string, unknown>;
  if (raw.gateVersion !== undefined) {
    const gate = await loadGate(raw.gateVersion, storageDir);
    gateVersion = gate.gateVersion;
    thresholds = gate.thresholds;
  }
  let runId = request.runId;
  const dir = runDirOf(storageDir, runId);
  if (existsSync(dir)) {
    if (raw.runId !== undefined) throw new BenchError(409, 'run_exists', `runId 已存在：${runId}（不覆盖已有运行，请换 runId 或新起）`);
    runId = `${runId}-${randomUUID().slice(0, 6)}`;
  }
  const finalDir = runDirOf(storageDir, runId);
  const config = request.config;
  const generate = deps.generator ?? makeOllamaGenerator({ baseUrl: request.baseUrl, fetchImpl: deps.fetchImpl });
  const options: RunOptions = {
    dataset: request.dataset,
    config,
    generate,
    runId,
    thresholds,
    gateVersion,
    hardware: { gpu: 'unknown' },
    now,
  };
  const startedAt = now().toISOString();
  const initialManifest = buildManifest(options, runId, startedAt, 'running', null, 'unknown');
  await updateManifest(finalDir, initialManifest);
  const job = await launchRun(options, initialManifest, storageDir, now);
  return { runId, status: 'running', statusUrl: `/api/bench/runs/${runId}`, manifest: initialManifest, done: job.done };
}

/** 续跑一个中断/取消/部分完成的 run：同配置同数据集，跳过已完成样本，不重复计样本。 */
export async function resumeBenchRun(runIdInput: unknown, deps: BenchRunDeps & { baseUrl?: string } = {}): Promise<{ runId: string; status: 'running'; statusUrl: string; resumedFrom: RunViewStatus; done: Promise<RunArtifacts> }> {
  const storageDir = deps.storageDir ?? resolveBenchStorageDir();
  const now = deps.now ?? (() => new Date());
  const runId = assertRunId(runIdInput);
  if (jobs.has(runId)) throw new BenchError(409, 'run_not_active', `运行仍在执行中，无需续跑：${runId}`);
  const snapshot = await readRunSnapshot(runId, storageDir);
  const manifest = snapshot.manifest;
  const allowed: RunManifest['status'][] = ['running', 'cancelled', 'partial'];
  if (!allowed.includes(manifest.status)) {
    throw new BenchError(409, 'run_not_resumable', `运行状态为 ${manifest.status}，不可续跑（仅 interrupted/cancelled/partial 可续跑）`);
  }
  const dataset = freshDatasetV1();
  if (manifest.datasetVersion !== dataset.datasetVersion) {
    throw new BenchError(400, 'invalid_dataset', `运行数据集版本 ${manifest.datasetVersion} 与当前可用版本 ${dataset.datasetVersion} 不一致，无法续跑`);
  }
  const rawBaseUrl = (deps.baseUrl ?? process.env.OLLAMA_BASE_URL ?? 'http://127.0.0.1:11434').trim();
  if (!isLocalOllamaUrl(rawBaseUrl)) throw new BenchError(400, 'invalid_base_url', 'Ollama 端点仅允许本机回环地址');
  const generate = deps.generator ?? makeOllamaGenerator({ baseUrl: rawBaseUrl, fetchImpl: deps.fetchImpl });
  const thresholds = snapshot.report?.gate.thresholds ?? { ...DEFAULT_THRESHOLDS };
  const gateVersion = snapshot.report?.gate.gateVersion ?? DEFAULT_GATE_VERSION;
  const options: RunOptions = {
    dataset,
    config: manifest.config,
    generate,
    runId,
    thresholds,
    gateVersion,
    hardware: { gpu: 'unknown' },
    now,
    resume: true,
  };
  const runningManifest: RunManifest = { ...manifest, status: 'running', endedAt: null };
  await updateManifest(runDirOf(storageDir, runId), runningManifest);
  const job = await launchRun(options, runningManifest, storageDir, now);
  return { runId, status: 'running', statusUrl: `/api/bench/runs/${runId}`, resumedFrom: manifest.status === 'running' ? 'interrupted' : manifest.status, done: job.done };
}

/** 取消正在执行的运行：停止后续样本，已完成结果保留，manifest/report 标 cancelled（不参与通过）。 */
export async function cancelBenchRun(runIdInput: unknown, storageDir: string = resolveBenchStorageDir()): Promise<{ ok: true; runId: string; status: RunViewStatus; completedSamples: number }> {
  const runId = assertRunId(runIdInput);
  const job = jobs.get(runId);
  if (!job) {
    await readRunSnapshot(runId, storageDir);
    throw new BenchError(409, 'run_not_active', `运行当前不在执行中，无法取消：${runId}`);
  }
  job.controller.abort();
  try { await job.done; } catch { /* failed manifest 已落盘，下面按实际状态返回 */ }
  const snapshot = await readRunSnapshot(runId, storageDir);
  return { ok: true, runId, status: snapshot.manifest.status, completedSamples: snapshot.results.length };
}

export async function getBenchRunStatus(runIdInput: unknown, storageDir: string = resolveBenchStorageDir()): Promise<{
  runId: string; status: RunViewStatus; active: boolean; resumable: boolean;
  progress: { completed: number; total: number } | null;
  resultsCount: number; manifest: RunManifest; report: RunReport | null;
}> {
  const runId = assertRunId(runIdInput);
  const snapshot = await readRunSnapshot(runId, storageDir);
  const job = jobs.get(runId);
  const manifestStatus = snapshot.manifest.status;
  const active = manifestStatus === 'running' && Boolean(job);
  const status: RunViewStatus = manifestStatus === 'running' && !job ? 'interrupted' : manifestStatus;
  return {
    runId,
    status,
    active,
    resumable: status === 'interrupted' || status === 'cancelled' || status === 'partial',
    progress: active && job ? { completed: job.completed, total: job.total } : null,
    resultsCount: snapshot.results.length,
    manifest: snapshot.manifest,
    report: snapshot.report,
  };
}

export async function listBenchRuns(storageDir: string = resolveBenchStorageDir()): Promise<{ runs: Array<Omit<StoredRunSummary, 'status'> & { status: RunViewStatus; active: boolean }>; corrupt: string[]; activeCount: number }> {
  const { runs, corrupt } = await listStoredRuns(storageDir);
  let activeCount = 0;
  const annotated = runs.map(run => {
    const job = jobs.get(run.runId);
    if (run.status === 'running' && !job) return { ...run, status: 'interrupted' as RunViewStatus, active: false };
    const active = run.status === 'running' && Boolean(job);
    if (active) activeCount += 1;
    return { ...run, status: run.status as RunViewStatus, active };
  });
  return { runs: annotated, corrupt, activeCount };
}

// ---------------------------------------------------------------------------
// 报告 / 对比
// ---------------------------------------------------------------------------

export async function getBenchReport(runIdInput: unknown, formatInput: unknown = 'json', storageDir: string = resolveBenchStorageDir()): Promise<{ runId: string; format: 'json' | 'md'; report: RunReport; markdown: string }> {
  const format = formatInput === undefined || formatInput === null || formatInput === '' ? 'json' : formatInput;
  if (format !== 'json' && format !== 'md') throw new BenchError(400, 'invalid_format', 'format 仅支持 json 或 md');
  const runId = assertRunId(runIdInput);
  const snapshot = await readRunSnapshot(runId, storageDir);
  if (!snapshot.report) {
    const state = snapshot.manifest.status === 'running' && !jobs.get(runId) ? 'interrupted' : snapshot.manifest.status;
    throw new BenchError(409, 'report_not_ready', `运行 ${runId} 当前状态为 ${state}，报告尚未生成`, { status: state });
  }
  return { runId, format, report: snapshot.report, markdown: reportToMarkdown(snapshot.report) };
}

export async function compareBenchRuns(input: unknown, storageDir: string = resolveBenchStorageDir()): Promise<{ comparison: ComparisonReport; markdown: string }> {
  if (!isRecord(input)) throw new BenchError(400, 'invalid_compare', '请求体必须是 JSON 对象');
  const baselineRunId = input.baselineRunId;
  if (typeof baselineRunId !== 'string' || !baselineRunId.trim()) throw new BenchError(400, 'invalid_compare', 'baselineRunId 必填');
  const candidateRunIds = input.candidateRunIds;
  if (!Array.isArray(candidateRunIds) || candidateRunIds.length === 0) throw new BenchError(400, 'invalid_compare', 'candidateRunIds 必须是非空数组');
  if (candidateRunIds.length > 5) throw new BenchError(400, 'invalid_compare', 'candidateRunIds 最多 5 个候选');
  const ids: string[] = [];
  for (const candidate of candidateRunIds) {
    if (typeof candidate !== 'string' || !candidate.trim()) throw new BenchError(400, 'invalid_compare', 'candidateRunIds 只能包含非空字符串');
    const id = assertRunId(candidate);
    if (id === baselineRunId) throw new BenchError(400, 'invalid_compare', '基线 run 不能同时作为候选');
    if (ids.includes(id)) throw new BenchError(400, 'invalid_compare', `候选 runId 重复：${id}`);
    ids.push(id);
  }
  const baselineId = assertRunId(baselineRunId);
  if (input.compareId !== undefined) {
    if (typeof input.compareId !== 'string' || !RUN_ID_PATTERN.test(input.compareId)) throw new BenchError(400, 'invalid_compare', 'compareId 非法');
  }
  const baselineSnap = await readRunSnapshot(baselineId, storageDir);
  if (!baselineSnap.report) throw new BenchError(409, 'run_not_ready', `基线运行 ${baselineId} 尚未生成报告（状态 ${baselineSnap.manifest.status}）`);
  const candidates = [] as Array<{ manifest: RunManifest; report: RunReport; results: typeof baselineSnap.results }>;
  for (const id of ids) {
    const snap = await readRunSnapshot(id, storageDir);
    if (!snap.report) throw new BenchError(409, 'run_not_ready', `候选运行 ${id} 尚未生成报告（状态 ${snap.manifest.status}）`);
    candidates.push({ manifest: snap.manifest, report: snap.report, results: snap.results });
  }
  try {
    const comparison = compareRuns({
      baseline: { manifest: baselineSnap.manifest, report: baselineSnap.report, results: baselineSnap.results },
      candidates,
      options: { ...(typeof input.compareId === 'string' ? { compareId: input.compareId } : {}) },
    });
    return { comparison, markdown: comparisonToMarkdown(comparison) };
  } catch (error) {
    if (error instanceof BenchCompareError) {
      throw new BenchError(error.code === 'dataset_mismatch' ? 409 : 400, error.code, error.message);
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// 评分（写）与报告重算
// ---------------------------------------------------------------------------

async function recomputeRunReport(runId: string, storageDir: string): Promise<RunReport | null> {
  const snapshot = await readRunSnapshot(runId, storageDir);
  if (!snapshot.report) return null;
  const dataset = freshDatasetV1();
  const ratings = await loadRatings(runId, storageDir);
  const thresholds = snapshot.report.gate.thresholds;
  const gateVersion = snapshot.report.gate.gateVersion;
  const hasHuman = ratings.some(r => r.evaluator.kind === 'human');
  const review = hasHuman || thresholds.humanReviewMinCoverage !== undefined
    ? summarizeHumanReview({ dataset, runId, ratings, arbitrations: [], options: { conflictThreshold: thresholds.conflictThreshold } })
    : undefined;
  const modelEval = ratings.some(r => r.evaluator.kind === 'model') ? summarizeModelEval(ratings, runId) : undefined;
  const next = buildReport(snapshot.manifest, snapshot.results, thresholds, gateVersion, review, modelEval);
  const dir = runDirOf(storageDir, runId);
  await writeAtomicJson(join(dir, 'report.json'), next);
  await writeAtomic(join(dir, 'report.md'), reportToMarkdown(next));
  return next;
}

export async function recordBenchRating(input: unknown, storageDir: string = resolveBenchStorageDir()): Promise<{ ok: true; rating: BenchRating; report: RunReport }> {
  if (!isRecord(input)) throw new BenchError(400, 'invalid_rating', '评分请求体必须是 JSON 对象');
  const runIdRaw = input.runId;
  if (typeof runIdRaw !== 'string' || !runIdRaw.trim()) throw new BenchError(400, 'invalid_rating', 'runId 必填');
  const runId = assertRunId(runIdRaw);
  const snapshot = await readRunSnapshot(runId, storageDir);
  if (!snapshot.report) throw new BenchError(409, 'run_not_ready', `运行 ${runId} 尚未生成报告（状态 ${snapshot.manifest.status}），不能录入评分`);
  const dataset = freshDatasetV1();
  if (snapshot.manifest.datasetVersion !== dataset.datasetVersion) {
    throw new BenchError(400, 'invalid_rating', `运行使用数据集 ${snapshot.manifest.datasetVersion}，与评分数据集 ${dataset.datasetVersion} 不一致，无法校验样本`);
  }
  const evaluator = isRecord(input.evaluator) ? input.evaluator : {};
  const scores = isRecord(input.scores) ? input.scores as BenchRating['scores'] : {};
  const rating: BenchRating = {
    ratingId: typeof input.ratingId === 'string' && input.ratingId.trim() ? input.ratingId.trim() : `rating-${randomUUID().slice(0, 12)}`,
    runId,
    sampleId: typeof input.sampleId === 'string' ? input.sampleId.trim() : '',
    evaluator: {
      kind: evaluator.kind as BenchRating['evaluator']['kind'],
      id: typeof evaluator.id === 'string' ? evaluator.id.trim() : '',
      ...(typeof evaluator.version === 'string' ? { version: evaluator.version } : {}),
      ...(typeof evaluator.promptHash === 'string' ? { promptHash: evaluator.promptHash } : {}),
    },
    scores,
    ...(typeof input.note === 'string' ? { note: input.note } : {}),
    createdAt: typeof input.createdAt === 'string' && input.createdAt ? input.createdAt : new Date().toISOString(),
  };
  const existing = await loadRatings(runId, storageDir);
  const issues = validateRating(rating, dataset, existing);
  if (issues.length > 0) {
    const duplicate = issues.some(issue => issue.problem.includes('重复') || issue.problem.includes('已评过'));
    throw new BenchError(duplicate ? 409 : 400, duplicate ? 'rating_duplicate' : 'invalid_rating', issues.map(issue => issue.problem).join('；'), { issues });
  }
  await saveRatings(runId, [...existing, rating], storageDir);
  const report = await recomputeRunReport(runId, storageDir);
  if (!report) throw new BenchError(409, 'run_not_ready', `运行 ${runId} 报告尚未生成，评分未生效`);
  return { ok: true, rating, report };
}

export async function listBenchRatings(runIdInput: unknown, storageDir: string = resolveBenchStorageDir()): Promise<{ runId: string; ratings: BenchRating[] }> {
  const runId = assertRunId(runIdInput);
  await readRunSnapshot(runId, storageDir);
  return { runId, ratings: await loadRatings(runId, storageDir) };
}

// ---------------------------------------------------------------------------
// 版本化阈值表（写）
// ---------------------------------------------------------------------------

const RATE_KEYS: Array<keyof GateThresholds> = ['structurePassRateMin', 'sourceFidelityMin', 'omissionRateMax', 'knownErrorRecallMin', 'falseAlarmRateMax', 'humanReviewMinCoverage', 'conflictThreshold'];

export async function saveBenchGate(input: unknown, storageDir: string = resolveBenchStorageDir()): Promise<StoredGate> {
  if (!isRecord(input)) throw new BenchError(400, 'invalid_gate', '请求体必须是 JSON 对象');
  const version = input.version ?? input.gateVersion;
  if (typeof version !== 'string' || !GATE_VERSION_PATTERN.test(version)) {
    throw new BenchError(400, 'invalid_gate', 'version 必填：字母数字开头，仅允许字母、数字、点、下划线、连字符（最长 41）');
  }
  const raw = input.thresholds;
  if (!isRecord(raw) || Object.keys(raw).length === 0) throw new BenchError(400, 'invalid_gate', 'thresholds 必须是非空对象');
  const allowed = ['structurePassRateMin', 'sourceFidelityMin', 'omissionRateMax', 'knownErrorRecallMin', 'falseAlarmRateMax', 'latencyP95MaxMs', 'humanReviewMinCoverage', 'conflictThreshold'];
  for (const key of Object.keys(raw)) {
    if (!allowed.includes(key)) throw new BenchError(400, 'invalid_gate', `未知阈值键：${key}（允许：${allowed.join('、')}）`);
  }
  const thresholds: GateThresholds = { ...DEFAULT_THRESHOLDS };
  for (const key of RATE_KEYS) {
    if (raw[key] === undefined) continue;
    const value = raw[key];
    const max = key === 'conflictThreshold' ? 5 : 1;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > max) {
      throw new BenchError(400, 'invalid_gate', `阈值 ${key} 必须是 0–${max} 的有限数字（实际 ${String(value)}）`);
    }
    thresholds[key] = value;
  }
  if (raw.latencyP95MaxMs !== undefined) {
    const value = raw.latencyP95MaxMs;
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > 3600000) {
      throw new BenchError(400, 'invalid_gate', '阈值 latencyP95MaxMs 必须是 (0, 3600000] 的有限数字');
    }
    thresholds.latencyP95MaxMs = value;
  }
  const stored: StoredGate = { schemaVersion: 1, gateVersion: version, thresholds, updatedAt: new Date().toISOString() };
  await saveGate(stored, storageDir);
  return stored;
}

export async function getBenchGate(versionInput: unknown, storageDir: string = resolveBenchStorageDir()): Promise<StoredGate> {
  return loadGate(versionInput, storageDir);
}

export async function listBenchGates(storageDir: string = resolveBenchStorageDir()): Promise<{ defaultGateVersion: string; versions: StoredGate[] }> {
  const { listGates } = await import('./store');
  return { defaultGateVersion: DEFAULT_GATE_VERSION, versions: await listGates(storageDir) };
}
