/**
 * #372 基准运行器（P1）：固定配置 × 固定数据集 → 记录 RunManifest → 逐样本评估 → 机器可读报告 + 门禁解释。
 * P1 不直接调用真实模型：generator 由调用方注入（单测用合成/夹具生成器；P3 接本地 Ollama 网关）。
 * 存储：可选落盘到 <storageDir>/runs/<runId>/{manifest.json,results.jsonl,report.json,report.md}（原子写）。
 */
import { cpus, hostname, release, totalmem, version as nodeVersion } from 'node:os';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  BenchCategory,
  BenchConfig,
  BenchDataset,
  BenchGenerator,
  BenchSample,
  GeneratorResult,
  KnownErrorType,
} from './types';
import { BENCH_CATEGORIES, KNOWN_ERROR_TYPES } from './types';
import { canonicalJson, datasetHash, sha256Hex } from './dataset';
import { evaluateRules, knownErrorDetectedByType, type RuleEvaluation } from './rules';

export const BENCH_RUNNER_VERSION = '1.0.0';
export const RULE_EVALUATOR = { id: 'rule-basic', version: '1.0.0', kind: 'rule' as const };

export type GateThresholds = {
  structurePassRateMin: number;
  sourceFidelityMin: number;
  omissionRateMax: number;
  knownErrorRecallMin: number;
  falseAlarmRateMax: number;
  /** 可选：提供则检查推理 P95 耗时；无耗时测量 → inconclusive。 */
  latencyP95MaxMs?: number;
};

export const DEFAULT_GATE_VERSION = '1.0.0';
export const DEFAULT_THRESHOLDS: GateThresholds = {
  structurePassRateMin: 0.98,
  sourceFidelityMin: 0.95,
  omissionRateMax: 0.05,
  knownErrorRecallMin: 1.0,
  falseAlarmRateMax: 0.05,
};

export type BenchHardware = { host: string; cpu: string; cores: number; ramGB: number; gpu: string; os: string; runtime: string };

export type RunManifest = {
  schemaVersion: 1;
  runId: string;
  runnerVersion: string;
  datasetVersion: string;
  datasetHash: string;
  config: BenchConfig;
  configHash: string;
  hardware: BenchHardware;
  repeatIndex: number;
  cacheState: 'cold' | 'warm';
  seedSupported: boolean | 'unknown';
  status: 'running' | 'completed' | 'partial' | 'failed' | 'cancelled';
  startedAt: string;
  endedAt: string | null;
  evaluators: { rule: { id: string; version: string } };
};

export type SampleResult = {
  sampleId: string;
  category: BenchCategory;
  kind: 'generation' | 'calibration';
  status: 'ok' | 'timeout' | 'unavailable' | 'error' | 'calibration';
  outputHash: string | null;
  outputText: string | null;
  rules: RuleEvaluation | null;
  /** 校准样本：金标错误类型、坏输出是否被检出、类型是否匹配、好输出是否被误判。 */
  knownError: { type: KnownErrorType; detected: boolean; typeMatched: boolean; goodOutputFlagged: boolean } | null;
  metrics: { loadMs: number | null; inferMs: number | null; totalMs: number | null; promptTokens: number | null; evalTokens: number | null; totalTokens: number | null };
  unknowns: string[];
  error: string | null;
};

export type GateFailure = { metric: string; threshold: number | null; actual: number | null; sampleIds: string[]; evaluatorKind: 'rule' | 'sample'; reason: string };
export type GateInconclusive = { metric: string; reason: string };
export type GateResult = {
  gateVersion: string;
  thresholds: GateThresholds;
  verdict: 'pass' | 'fail' | 'inconclusive';
  passed: boolean;
  failures: GateFailure[];
  inconclusive: GateInconclusive[];
};

export type RunReport = {
  schemaVersion: 1;
  runId: string;
  configId: string;
  config: BenchConfig;
  datasetVersion: string;
  datasetHash: string;
  status: RunManifest['status'];
  coverage: Record<BenchCategory, number>;
  errorTypeCoverage: Record<KnownErrorType, number>;
  metrics: {
    structurePassRate: { value: number | null; n: number; unknown: number; by: 'rule' };
    sourceFidelity: { value: number | null; n: number; unknown: number; by: 'rule' };
    omissionRate: { value: number | null; n: number; unknown: number; by: 'rule' };
    knownErrorRecall: { value: number | null; n: number; by: 'rule' };
    falseAlarmRate: { value: number | null; n: number; by: 'rule' };
    latency: { loadMs: number | null; inferMsP50: number | null; inferMsP95: number | null; n: number; cold: boolean };
    resources: { totalTokensMedian: number | null; n: number; costUsd: 'unknown'; costReason: string };
  };
  evaluators: { rule: { id: string; version: string }; model: { status: 'not-run' }; human: { status: 'not-run' } };
  failedSamples: Array<{ sampleId: string; status: string; kinds: string[] }>;
  gate: GateResult;
};

export type RunOptions = {
  dataset: BenchDataset;
  config: BenchConfig;
  generate?: BenchGenerator;
  runId?: string;
  repeatIndex?: number;
  thresholds?: Partial<GateThresholds>;
  gateVersion?: string;
  hardware?: Partial<BenchHardware>;
  now?: () => Date;
  /** 提供则落盘到该目录（runs/<runId>/…）；不提供则只在内存返回。 */
  storageDir?: string | null;
};

export type RunArtifacts = { manifest: RunManifest; results: SampleResult[]; report: RunReport };

function hashOutput(text: string): string {
  return `sha256:${sha256Hex(text)}`;
}

function renderPrompt(template: string, input: string): string {
  return template.includes('{{input}}') ? template.split('{{input}}').join(input) : `${template}\n${input}`;
}

function numOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function nearestRank(sorted: number[], p: number): number | null {
  if (!sorted.length) return null;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[index] ?? null;
}

function median(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid] ?? null;
  return ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

export function configHash(config: BenchConfig): string {
  return `sha256:${sha256Hex(canonicalJson(config))}`;
}

export function exitCodeForVerdict(verdict: GateResult['verdict']): number {
  return verdict === 'pass' ? 0 : verdict === 'fail' ? 1 : 2;
}

function evaluateCalibration(sample: BenchSample): SampleResult {
  const fixture = sample.knownError!;
  const bad = evaluateRules(sample, fixture.badOutput);
  const good = evaluateRules(sample, fixture.goodOutput);
  return {
    sampleId: sample.sampleId,
    category: sample.category,
    kind: 'calibration',
    status: 'calibration',
    outputHash: null,
    outputText: null,
    rules: bad,
    knownError: {
      type: fixture.type,
      detected: bad.violations.length > 0,
      typeMatched: knownErrorDetectedByType(fixture.type, bad),
      goodOutputFlagged: good.violations.length > 0,
    },
    metrics: { loadMs: null, inferMs: null, totalMs: null, promptTokens: null, evalTokens: null, totalTokens: null },
    unknowns: [],
    error: null,
  };
}

type GenerationOutcome = { result: SampleResult; seedSupported?: boolean };

async function evaluateGeneration(sample: BenchSample, config: BenchConfig, generate: BenchGenerator | undefined, promptTemplate: string): Promise<GenerationOutcome> {
  const base: SampleResult = {
    sampleId: sample.sampleId,
    category: sample.category,
    kind: 'generation',
    status: 'ok',
    outputHash: null,
    outputText: null,
    rules: null,
    knownError: null,
    metrics: { loadMs: null, inferMs: null, totalMs: null, promptTokens: null, evalTokens: null, totalTokens: null },
    unknowns: [],
    error: null,
  };
  if (!generate) {
    return { result: { ...base, status: 'error', unknowns: ['output', 'latency', 'tokens'], error: 'no generator configured' } };
  }
  let result: GeneratorResult;
  try {
    result = await generate({ sample, prompt: renderPrompt(promptTemplate, sample.input), config });
  } catch (error) {
    return { result: { ...base, status: 'error', unknowns: ['output', 'latency', 'tokens'], error: error instanceof Error ? error.message : String(error) } };
  }
  if (result.error) {
    return {
      result: {
        ...base,
        status: result.error,
        metrics: { ...base.metrics, inferMs: numOrNull(result.latencyMs), loadMs: config.cacheState === 'cold' ? numOrNull(result.loadMs) : null },
        unknowns: ['output', 'tokens'],
        error: result.errorMessage ?? result.error,
      },
      ...(typeof result.seedSupported === 'boolean' ? { seedSupported: result.seedSupported } : {}),
    };
  }
  const text = typeof result.text === 'string' ? result.text : '';
  const rules = evaluateRules(sample, text);
  const inferMs = numOrNull(result.latencyMs);
  const loadMs = config.cacheState === 'cold' ? numOrNull(result.loadMs) : null;
  const promptTokens = numOrNull(result.usage?.promptTokens);
  const evalTokens = numOrNull(result.usage?.evalTokens);
  const totalTokens = numOrNull(result.usage?.totalTokens) ?? (promptTokens !== null && evalTokens !== null ? promptTokens + evalTokens : null);
  const unknowns: string[] = [];
  if (inferMs === null) unknowns.push('latency');
  if (config.cacheState === 'cold' && loadMs === null) unknowns.push('loadMs');
  if (totalTokens === null) unknowns.push('tokens');
  return {
    result: {
      ...base,
      status: 'ok',
      outputHash: hashOutput(text),
      outputText: text,
      rules,
      metrics: { loadMs, inferMs, totalMs: inferMs === null ? null : inferMs + (loadMs ?? 0), promptTokens, evalTokens, totalTokens },
      unknowns,
    },
    ...(typeof result.seedSupported === 'boolean' ? { seedSupported: result.seedSupported } : {}),
  };
}

export function evaluateGate(report: RunReport, thresholds: GateThresholds, gateVersion: string): GateResult {
  const { metrics } = report;
  const failures: GateFailure[] = [];
  const inconclusive: GateInconclusive[] = [];

  const missingCategories = BENCH_CATEGORIES.filter(category => (report.coverage[category] ?? 0) < 1);
  const missingErrorTypes = KNOWN_ERROR_TYPES.filter(type => (report.errorTypeCoverage[type] ?? 0) < 1);
  if (missingCategories.length || missingErrorTypes.length) {
    failures.push({
      metric: 'coverage', threshold: 1, actual: BENCH_CATEGORIES.length - missingCategories.length, sampleIds: [],
      evaluatorKind: 'sample',
      reason: [missingCategories.length ? `缺少类别：${missingCategories.join(', ')}` : '', missingErrorTypes.length ? `缺少已知错误类型：${missingErrorTypes.join(', ')}` : ''].filter(Boolean).join('；'),
    });
  }

  if (metrics.knownErrorRecall.value === null) {
    inconclusive.push({ metric: 'knownErrorRecall', reason: '无校准金标样本' });
  } else if (metrics.knownErrorRecall.value < thresholds.knownErrorRecallMin) {
    const missed = report.failedSamples.filter(item => item.kinds.includes('known-error-missed')).map(item => item.sampleId);
    failures.push({ metric: 'knownErrorRecall', threshold: thresholds.knownErrorRecallMin, actual: metrics.knownErrorRecall.value, sampleIds: missed, evaluatorKind: 'rule', reason: '已知错误金标样本未被规则检出（漏检）' });
  }
  if (metrics.falseAlarmRate.value !== null && metrics.falseAlarmRate.value > thresholds.falseAlarmRateMax) {
    const flagged = report.failedSamples.filter(item => item.kinds.includes('calibration-good-flagged')).map(item => item.sampleId);
    failures.push({ metric: 'falseAlarmRate', threshold: thresholds.falseAlarmRateMax, actual: metrics.falseAlarmRate.value, sampleIds: flagged, evaluatorKind: 'rule', reason: '正确参考输出被规则误判' });
  }

  const unknown = metrics.structurePassRate.unknown;
  if (unknown > 0) {
    for (const metric of ['structurePassRate', 'sourceFidelity', 'omissionRate']) {
      inconclusive.push({ metric, reason: `${unknown} 个生成样本无有效输出：${report.failedSamples.filter(s => s.status !== 'ok' && s.status !== 'calibration').map(s => `${s.sampleId}(${s.status})`).join(', ')}` });
    }
  } else {
    if (metrics.structurePassRate.value === null) inconclusive.push({ metric: 'structurePassRate', reason: '无有效生成样本' });
    else if (metrics.structurePassRate.value < thresholds.structurePassRateMin) {
      failures.push({ metric: 'structurePassRate', threshold: thresholds.structurePassRateMin, actual: metrics.structurePassRate.value, sampleIds: report.failedSamples.filter(s => s.kinds.includes('structure')).map(s => s.sampleId), evaluatorKind: 'rule', reason: '结构成功率低于阈值' });
    }
    if (metrics.sourceFidelity.value === null) inconclusive.push({ metric: 'sourceFidelity', reason: '无有效生成样本' });
    else if (metrics.sourceFidelity.value < thresholds.sourceFidelityMin) {
      failures.push({ metric: 'sourceFidelity', threshold: thresholds.sourceFidelityMin, actual: metrics.sourceFidelity.value, sampleIds: report.failedSamples.filter(s => s.kinds.includes('omission')).map(s => s.sampleId), evaluatorKind: 'rule', reason: '来源忠实性低于阈值（金标内容缺失）' });
    }
    if (metrics.omissionRate.value === null) inconclusive.push({ metric: 'omissionRate', reason: '无有效生成样本' });
    else if (metrics.omissionRate.value > thresholds.omissionRateMax) {
      failures.push({ metric: 'omissionRate', threshold: thresholds.omissionRateMax, actual: metrics.omissionRate.value, sampleIds: report.failedSamples.filter(s => s.kinds.includes('omission')).map(s => s.sampleId), evaluatorKind: 'rule', reason: '遗漏率高于阈值' });
    }
  }

  if (typeof thresholds.latencyP95MaxMs === 'number') {
    if (metrics.latency.inferMsP95 === null) {
      inconclusive.push({ metric: 'inferMsP95', reason: '无耗时测量（unknown）' });
    } else if (metrics.latency.inferMsP95 > thresholds.latencyP95MaxMs) {
      failures.push({ metric: 'inferMsP95', threshold: thresholds.latencyP95MaxMs, actual: metrics.latency.inferMsP95, sampleIds: [], evaluatorKind: 'rule', reason: 'P95 推理耗时超过阈值' });
    }
  }

  const verdict: GateResult['verdict'] = failures.length > 0 ? 'fail' : inconclusive.length > 0 ? 'inconclusive' : 'pass';
  return { gateVersion, thresholds, verdict, passed: verdict === 'pass', failures, inconclusive };
}

export function buildReport(manifest: RunManifest, results: SampleResult[], thresholds: GateThresholds, gateVersion: string): RunReport {
  const generation = results.filter(r => r.kind === 'generation');
  const calibration = results.filter(r => r.kind === 'calibration');
  const valid = generation.filter(r => r.status === 'ok' && r.rules !== null);
  const unknown = generation.length - valid.length;

  const structurePassRateValue = valid.length ? valid.filter(r => r.rules!.structurePass).length / valid.length : null;
  const fidelityValues = valid.map(r => r.rules!.sourceFidelity).filter((v): v is number => typeof v === 'number');
  const sourceFidelityValue = fidelityValues.length ? fidelityValues.reduce((a, b) => a + b, 0) / fidelityValues.length : null;
  const omissionValues = valid.map(r => r.rules!.omissionRate).filter((v): v is number => typeof v === 'number');
  const omissionRateValue = omissionValues.length ? omissionValues.reduce((a, b) => a + b, 0) / omissionValues.length : null;

  const detected = calibration.filter(r => r.knownError?.detected === true).length;
  const flaggedGood = calibration.filter(r => r.knownError?.goodOutputFlagged === true).length;

  const inferTimes = valid.map(r => r.metrics.inferMs).filter((v): v is number => typeof v === 'number').sort((a, b) => a - b);
  const loadTimes = results.map(r => r.metrics.loadMs).filter((v): v is number => typeof v === 'number');
  const tokens = valid.map(r => r.metrics.totalTokens).filter((v): v is number => typeof v === 'number');

  const failedSamples: RunReport['failedSamples'] = [];
  for (const r of calibration) {
    const kinds: string[] = [];
    if (r.knownError && !r.knownError.detected) kinds.push('known-error-missed');
    if (r.knownError && !r.knownError.typeMatched) kinds.push('known-error-type-unmatched');
    if (r.knownError?.goodOutputFlagged) kinds.push('calibration-good-flagged');
    if (kinds.length) failedSamples.push({ sampleId: r.sampleId, status: r.status, kinds });
  }
  for (const r of generation) {
    if (r.status !== 'ok' || !r.rules) {
      failedSamples.push({ sampleId: r.sampleId, status: r.status, kinds: [r.status] });
      continue;
    }
    const kinds: string[] = [];
    if (!r.rules.structurePass) kinds.push('structure');
    if (r.rules.missing.length) kinds.push('omission');
    if (r.rules.forbiddenFound.length || r.rules.tooLong || r.rules.tooShort) kinds.push('rule-violation');
    if (kinds.length) failedSamples.push({ sampleId: r.sampleId, status: r.status, kinds });
  }

  const coverage = Object.fromEntries(BENCH_CATEGORIES.map(category => [category, 0])) as Record<BenchCategory, number>;
  const errorTypeCoverage = Object.fromEntries(KNOWN_ERROR_TYPES.map(type => [type, 0])) as Record<KnownErrorType, number>;
  for (const r of results) {
    coverage[r.category] += 1;
    if (r.knownError) errorTypeCoverage[r.knownError.type] += 1;
  }

  const report: RunReport = {
    schemaVersion: 1,
    runId: manifest.runId,
    configId: manifest.config.configId,
    config: manifest.config,
    datasetVersion: manifest.datasetVersion,
    datasetHash: manifest.datasetHash,
    status: manifest.status,
    coverage,
    errorTypeCoverage,
    metrics: {
      structurePassRate: { value: structurePassRateValue, n: valid.length, unknown, by: 'rule' },
      sourceFidelity: { value: sourceFidelityValue, n: fidelityValues.length, unknown, by: 'rule' },
      omissionRate: { value: omissionRateValue, n: omissionValues.length, unknown, by: 'rule' },
      knownErrorRecall: { value: calibration.length ? detected / calibration.length : null, n: calibration.length, by: 'rule' },
      falseAlarmRate: { value: calibration.length ? flaggedGood / calibration.length : null, n: calibration.length, by: 'rule' },
      latency: { loadMs: loadTimes.length ? Math.max(...loadTimes) : null, inferMsP50: nearestRank(inferTimes, 0.5), inferMsP95: nearestRank(inferTimes, 0.95), n: inferTimes.length, cold: manifest.cacheState === 'cold' },
      resources: { totalTokensMedian: median(tokens), n: tokens.length, costUsd: 'unknown', costReason: '未接入 #347 账本（P1 不记录费用）' },
    },
    evaluators: { rule: { id: RULE_EVALUATOR.id, version: RULE_EVALUATOR.version }, model: { status: 'not-run' }, human: { status: 'not-run' } },
    failedSamples,
    gate: { gateVersion, thresholds, verdict: 'pass', passed: false, failures: [], inconclusive: [] },
  };
  report.gate = evaluateGate(report, thresholds, gateVersion);
  return report;
}

function defaultHardware(): BenchHardware {
  const cpuList = cpus();
  return {
    host: hostname(),
    cpu: cpuList[0]?.model ?? 'unknown',
    cores: cpuList.length,
    ramGB: Math.round((totalmem() / 1024 ** 3) * 10) / 10,
    gpu: 'unknown',
    os: `${process.platform} ${release()}`,
    runtime: `node ${nodeVersion()}`,
  };
}

export function buildManifest(options: RunOptions, runId: string, startedAt: string, status: RunManifest['status'], endedAt: string | null, seedSupported: boolean | 'unknown'): RunManifest {
  return {
    schemaVersion: 1,
    runId,
    runnerVersion: BENCH_RUNNER_VERSION,
    datasetVersion: options.dataset.datasetVersion,
    datasetHash: datasetHash(options.dataset),
    config: options.config,
    configHash: configHash(options.config),
    hardware: { ...defaultHardware(), ...(options.hardware ?? {}) },
    repeatIndex: options.repeatIndex ?? 1,
    cacheState: options.config.cacheState,
    seedSupported,
    status,
    startedAt,
    endedAt,
    evaluators: { rule: { id: RULE_EVALUATOR.id, version: RULE_EVALUATOR.version } },
  };
}

async function writeAtomic(path: string, content: string): Promise<void> {
  const temporary = `${path}.tmp`;
  await writeFile(temporary, content, 'utf8');
  await rename(temporary, path);
}

export function reportToMarkdown(report: RunReport): string {
  const m = report.metrics;
  const fmt = (value: number | null, digits = 4): string => (value === null ? 'unknown' : value.toFixed(digits));
  const lines = [
    `# 基准报告 · ${report.runId}`,
    '',
    `- 数据集：${report.datasetVersion}（${report.datasetHash}）`,
    `- 配置：${report.config.configId} / ${report.config.configType} / ${report.config.provider} · ${report.config.model} / prompt ${report.config.promptId}@${report.config.promptVersion} / ${report.config.cacheState}`,
    `- 状态：${report.status}；门禁结论：**${report.gate.verdict}**（gate ${report.gate.gateVersion}）`,
    '',
    '## 指标（评价者 kind=rule）',
    '',
    '| 指标 | 值 | 有效 n | unknown | 评价者 |',
    '|---|---|---|---|---|',
    `| structurePassRate | ${fmt(m.structurePassRate.value)} | ${m.structurePassRate.n} | ${m.structurePassRate.unknown} | rule |`,
    `| sourceFidelity | ${fmt(m.sourceFidelity.value)} | ${m.sourceFidelity.n} | ${m.sourceFidelity.unknown} | rule |`,
    `| omissionRate | ${fmt(m.omissionRate.value)} | ${m.omissionRate.n} | ${m.omissionRate.unknown} | rule |`,
    `| knownErrorRecall | ${fmt(m.knownErrorRecall.value)} | ${m.knownErrorRecall.n} | - | rule（校准金标） |`,
    `| falseAlarmRate | ${fmt(m.falseAlarmRate.value)} | ${m.falseAlarmRate.n} | - | rule（校准金标） |`,
    `| inferMs P50/P95 | ${m.latency.inferMsP50 ?? 'unknown'} / ${m.latency.inferMsP95 ?? 'unknown'} | ${m.latency.n} | - | 测量 |`,
    `| loadMs（${m.latency.cold ? 'cold' : 'warm'}） | ${m.latency.loadMs ?? 'unknown'} | - | - | 测量 |`,
    `| totalTokens（median） | ${m.resources.totalTokensMedian ?? 'unknown'} | ${m.resources.n} | - | 测量 |`,
    `| costUsd | unknown | - | - | ${m.resources.costReason} |`,
    '',
    '## 覆盖',
    '',
    `- 类别：${Object.entries(report.coverage).map(([k, v]) => `${k}=${v}`).join('，')}`,
    `- 已知错误金标：${Object.entries(report.errorTypeCoverage).map(([k, v]) => `${k}=${v}`).join('，')}`,
    '',
    '## 门禁解释',
    '',
  ];
  if (report.gate.failures.length === 0) lines.push('- 无失败项');
  for (const failure of report.gate.failures) {
    lines.push(`- FAIL **${failure.metric}**：实际 ${failure.actual ?? 'unknown'} / 阈值 ${failure.threshold ?? 'n/a'}；评价者 ${failure.evaluatorKind}；样本 ${failure.sampleIds.join(', ') || '-'}；原因：${failure.reason}`);
  }
  for (const item of report.gate.inconclusive) lines.push(`- INCONCLUSIVE **${item.metric}**：${item.reason}`);
  if (report.evaluators.model.status === 'not-run' && report.evaluators.human.status === 'not-run') {
    lines.push('', '> 模型裁判与人工评分：P1 未启用（not-run）。本报告仅含规则层结果。');
  }
  lines.push('');
  return lines.join('\n');
}

/** 运行基准：评估全部样本并（可选）落盘。 */
export async function runBenchmark(options: RunOptions): Promise<RunArtifacts> {
  const now = options.now ?? (() => new Date());
  const startedAt = now().toISOString();
  const cfgHash = configHash(options.config);
  const runId = options.runId ?? `run-${startedAt.replace(/[-:.TZ]/g, '').slice(0, 14)}-${cfgHash.slice('sha256:'.length, 'sha256:'.length + 8)}`;
  const promptTemplate = options.config.promptTemplate;

  const results: SampleResult[] = [];
  const seedFlags: boolean[] = [];
  for (const sample of options.dataset.samples) {
    if (sample.category === 'error-induction' && sample.knownError) {
      results.push(evaluateCalibration(sample));
      continue;
    }
    const outcome = await evaluateGeneration(sample, options.config, options.generate, promptTemplate);
    if (typeof outcome.seedSupported === 'boolean') seedFlags.push(outcome.seedSupported);
    results.push(outcome.result);
  }

  const generation = results.filter(r => r.kind === 'generation');
  const failedGeneration = generation.filter(r => r.status !== 'ok');
  const status: RunManifest['status'] = generation.length === 0 ? 'completed' : failedGeneration.length === 0 ? 'completed' : failedGeneration.length === generation.length ? 'failed' : 'partial';
  const seedSupported: boolean | 'unknown' = seedFlags.length === 0 ? 'unknown' : seedFlags.every(Boolean);

  const endedAt = now().toISOString();
  const manifest = buildManifest(options, runId, startedAt, status, endedAt, seedSupported);
  const thresholds: GateThresholds = { ...DEFAULT_THRESHOLDS, ...(options.thresholds ?? {}) };
  const report = buildReport(manifest, results, thresholds, options.gateVersion ?? DEFAULT_GATE_VERSION);

  if (options.storageDir) {
    const dir = join(options.storageDir, 'runs', runId);
    await mkdir(dir, { recursive: true });
    await writeAtomic(join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    await writeAtomic(join(dir, 'results.jsonl'), `${results.map(r => JSON.stringify(r)).join('\n')}\n`);
    await writeAtomic(join(dir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
    await writeAtomic(join(dir, 'report.md'), reportToMarkdown(report));
  }
  return { manifest, results, report };
}
