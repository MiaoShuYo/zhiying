/**
 * #372 基准对比报告（P2）：同 datasetHash 才可对比；质量维度 better/worse/same/unknown；
 * 退化样本清单；冷/热态不同的耗时行标 not-comparable；不足两个配置 → insufficient_configs。
 */
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { BenchConfig } from './types';
import type { GateResult, RunManifest, RunReport, SampleResult } from './runner';

export type RunSnapshot = { manifest: RunManifest; report: RunReport; results: SampleResult[] };

export class BenchCompareError extends Error {
  code: 'dataset_mismatch' | 'invalid_input';
  constructor(code: BenchCompareError['code'], message: string) {
    super(message);
    this.name = 'BenchCompareError';
    this.code = code;
  }
}

export type MetricStatus = 'better' | 'worse' | 'same' | 'unknown' | 'not-comparable';
export type MetricComparison = {
  metric: string;
  label: string;
  direction: 'higher-better' | 'lower-better';
  baseline: number | null;
  candidate: number | null;
  delta: number | null;
  status: MetricStatus;
  evaluatorKind: 'rule' | 'measure';
};

export type ConfigDelta = {
  declaredConfigType: BenchConfig['configType'];
  changes: {
    model: { from: string; to: string; changed: boolean };
    prompt: { from: string; to: string; changed: boolean };
    params: Array<{ key: string; from: unknown; to: unknown }>;
    cacheState: { from: string; to: string; changed: boolean };
  };
  actualChangedKinds: string[];
  typeMatchesChange: boolean;
};

export type SampleChange = { sampleId: string; category: string; kinds: string[]; baselineKinds: string[] };
export type CandidateComparison = {
  runId: string;
  configId: string;
  label: string | null;
  configType: BenchConfig['configType'];
  cacheState: 'cold' | 'warm';
  gateVerdict: GateResult['verdict'];
  /** 人工复核门处于 pending_review（未录齐人工评分）：如实标注，不冒充 pass，也不把规则层质量对比拖成 inconclusive。 */
  humanReviewPending: boolean;
  configDelta: ConfigDelta;
  metrics: MetricComparison[];
  latencyComparable: boolean;
  latencyNote: string;
  regressions: SampleChange[];
  improvements: SampleChange[];
  stillFailing: SampleChange[];
  qualityVerdict: 'improved' | 'regressed' | 'mixed' | 'same' | 'inconclusive';
  inconclusiveReasons: string[];
};

export type ComparisonReport = {
  schemaVersion: 1;
  compareId: string;
  createdAt: string;
  datasetVersion: string;
  datasetHash: string;
  baseline: { runId: string; configId: string; label: string | null; configType: BenchConfig['configType']; cacheState: 'cold' | 'warm'; gateVerdict: GateResult['verdict'] };
  candidates: CandidateComparison[];
  verdict: 'improved' | 'regressed' | 'mixed' | 'same' | 'inconclusive' | 'insufficient_configs';
  insufficient_configs: boolean;
  note: string;
};

const MIN_QUALITY = 1e-9;

function compareValue(metric: string, label: string, direction: MetricComparison['direction'], evaluatorKind: MetricComparison['evaluatorKind'], baseline: number | null, candidate: number | null, comparable = true): MetricComparison {
  if (!comparable) return { metric, label, direction, baseline, candidate, delta: baseline !== null && candidate !== null ? candidate - baseline : null, status: 'not-comparable', evaluatorKind };
  if (baseline === null || candidate === null) return { metric, label, direction, baseline, candidate, delta: null, status: 'unknown', evaluatorKind };
  const delta = candidate - baseline;
  let status: MetricStatus;
  if (Math.abs(delta) <= MIN_QUALITY) status = 'same';
  else if (direction === 'higher-better') status = delta > 0 ? 'better' : 'worse';
  else status = delta < 0 ? 'better' : 'worse';
  return { metric, label, direction, baseline, candidate, delta, status, evaluatorKind };
}

function configDelta(base: BenchConfig, cand: BenchConfig): ConfigDelta {
  const params: ConfigDelta['changes']['params'] = [];
  const keys = new Set([...Object.keys(base.params ?? {}), ...Object.keys(cand.params ?? {})]);
  for (const key of [...keys].sort()) {
    const from = (base.params as Record<string, unknown> | undefined)?.[key] ?? null;
    const to = (cand.params as Record<string, unknown> | undefined)?.[key] ?? null;
    if (JSON.stringify(from) !== JSON.stringify(to)) params.push({ key, from, to });
  }
  const changes = {
    model: { from: `${base.provider}/${base.model}`, to: `${cand.provider}/${cand.model}`, changed: `${base.provider}/${base.model}` !== `${cand.provider}/${cand.model}` },
    prompt: { from: `${base.promptId}@${base.promptVersion}`, to: `${cand.promptId}@${cand.promptVersion}`, changed: `${base.promptId}@${base.promptVersion}` !== `${cand.promptId}@${cand.promptVersion}` },
    params,
    cacheState: { from: base.cacheState, to: cand.cacheState, changed: base.cacheState !== cand.cacheState },
  };
  const actualChangedKinds: string[] = [];
  if (changes.model.changed) actualChangedKinds.push('model');
  if (changes.prompt.changed) actualChangedKinds.push('prompt');
  if (params.length) actualChangedKinds.push('params');
  if (changes.cacheState.changed) actualChangedKinds.push('cacheState');
  const declared = cand.configType;
  const qualityKinds = actualChangedKinds.filter(k => k !== 'cacheState');
  const typeMatchesChange = declared === 'model' ? changes.model.changed : declared === 'prompt' ? changes.prompt.changed : declared === 'params' ? params.length > 0 : false;
  return { declaredConfigType: declared, changes, actualChangedKinds, typeMatchesChange: typeMatchesChange || qualityKinds.length === 0 };
}

function samplePass(result: SampleResult | undefined): { pass: boolean; kinds: string[] } {
  if (!result || result.kind !== 'generation') return { pass: false, kinds: ['missing'] };
  if (result.status !== 'ok' || !result.rules) return { pass: false, kinds: [result.status] };
  const kinds: string[] = [];
  if (!result.rules.structurePass) kinds.push('structure');
  if (result.rules.missing.length) kinds.push('omission');
  if (result.rules.forbiddenFound.length) kinds.push('forbidden-value');
  if (result.rules.tooLong) kinds.push('overlong');
  if (result.rules.tooShort) kinds.push('too-short');
  return { pass: kinds.length === 0, kinds };
}

export type CompareOptions = { compareId?: string; now?: () => Date };

/** 对比一个基线 run 与若干候选 run（均需带 manifest/report/results）。 */
export function compareRuns(input: { baseline: RunSnapshot; candidates: RunSnapshot[]; options?: CompareOptions }): ComparisonReport {
  const { baseline, candidates } = input;
  const now = input.options?.now ?? (() => new Date());
  const createdAt = now().toISOString();
  const compareId = input.options?.compareId ?? `cmp-${createdAt.replace(/[-:.TZ]/g, '').slice(0, 14)}-${baseline.manifest.runId.slice(-4)}`;
  const base = baseline.report;
  const baseManifest = baseline.manifest;

  for (const candidate of candidates) {
    if (candidate.report.datasetHash !== base.datasetHash || candidate.manifest.datasetHash !== baseManifest.datasetHash) {
      throw new BenchCompareError('dataset_mismatch', `数据集哈希不一致，禁止对比：基线 ${base.datasetHash} vs 候选 ${candidate.report.datasetHash}（${candidate.manifest.runId}）`);
    }
  }

  const summary = {
    schemaVersion: 1 as const,
    compareId,
    createdAt,
    datasetVersion: base.datasetVersion,
    datasetHash: base.datasetHash,
    baseline: { runId: base.runId, configId: base.configId, label: base.config.label ?? null, configType: base.config.configType, cacheState: baseManifest.cacheState, gateVerdict: base.gate.verdict },
    candidates: [] as CandidateComparison[],
    verdict: 'same' as ComparisonReport['verdict'],
    insufficient_configs: candidates.length === 0,
    note: '',
  };
  if (candidates.length === 0) {
    summary.verdict = 'insufficient_configs';
    summary.note = '不足两个配置/运行（仅基线），不生成对比结论，不得伪造对比。';
    return summary;
  }

  const baseLatency = base.metrics.latency;
  for (const candidate of candidates) {
    const cand = candidate.report;
    const candManifest = candidate.manifest;
    const delta = configDelta(base.config, cand.config);
    const latencyComparable = baseManifest.cacheState === candManifest.cacheState;
    const cLatency = cand.metrics.latency;
    const metrics: MetricComparison[] = [
      compareValue('structurePassRate', '结构成功率', 'higher-better', 'rule', base.metrics.structurePassRate.value, cand.metrics.structurePassRate.value),
      compareValue('sourceFidelity', '来源忠实性', 'higher-better', 'rule', base.metrics.sourceFidelity.value, cand.metrics.sourceFidelity.value),
      compareValue('omissionRate', '遗漏率', 'lower-better', 'rule', base.metrics.omissionRate.value, cand.metrics.omissionRate.value),
      compareValue('knownErrorRecall', '已知错误金标检出率', 'higher-better', 'rule', base.metrics.knownErrorRecall.value, cand.metrics.knownErrorRecall.value),
      compareValue('falseAlarmRate', '校准误报率', 'lower-better', 'rule', base.metrics.falseAlarmRate.value, cand.metrics.falseAlarmRate.value),
      compareValue('latency.inferMsP50', '推理 P50 (ms)', 'lower-better', 'measure', baseLatency.inferMsP50, cLatency.inferMsP50, latencyComparable),
      compareValue('latency.inferMsP95', '推理 P95 (ms)', 'lower-better', 'measure', baseLatency.inferMsP95, cLatency.inferMsP95, latencyComparable),
      compareValue('latency.loadMs', '模型加载 (ms)', 'lower-better', 'measure', baseLatency.loadMs, cLatency.loadMs, latencyComparable),
      compareValue('resources.totalTokensMedian', '总 tokens 中位数', 'lower-better', 'measure', base.metrics.resources.totalTokensMedian, cand.metrics.resources.totalTokensMedian),
    ];

    const regressions: SampleChange[] = [];
    const improvements: SampleChange[] = [];
    const stillFailing: SampleChange[] = [];
    const baseResults = new Map(baseline.results.map(r => [r.sampleId, r]));
    for (const candResult of candidate.results) {
      if (candResult.kind !== 'generation') continue;
      const baseResult = baseResults.get(candResult.sampleId);
      if (!baseResult || baseResult.kind !== 'generation') continue;
      const b = samplePass(baseResult);
      const c = samplePass(candResult);
      if (b.pass && !c.pass) regressions.push({ sampleId: candResult.sampleId, category: candResult.category, kinds: c.kinds, baselineKinds: b.kinds });
      else if (!b.pass && c.pass) improvements.push({ sampleId: candResult.sampleId, category: candResult.category, kinds: b.kinds, baselineKinds: b.kinds });
      else if (!b.pass && !c.pass) stillFailing.push({ sampleId: candResult.sampleId, category: candResult.category, kinds: c.kinds, baselineKinds: b.kinds });
    }

    const inconclusiveReasons: string[] = [];
    // 规则层 inconclusive 才影响质量对比；人工复核 pending_review 单独如实标注（不冒充 pass）
    const baseRuleInc = base.gate.inconclusive.filter(i => !i.metric.startsWith('humanReview'));
    const candRuleInc = cand.gate.inconclusive.filter(i => !i.metric.startsWith('humanReview'));
    const humanReviewPending = [...base.gate.inconclusive, ...cand.gate.inconclusive].some(i => i.metric.startsWith('humanReview'));
    if (baseRuleInc.length) inconclusiveReasons.push(`基线规则门禁 inconclusive：${baseRuleInc.map(i => i.metric).join(', ')}`);
    if (candRuleInc.length) inconclusiveReasons.push(`候选规则门禁 inconclusive：${candRuleInc.map(i => i.metric).join(', ')}`);
    const qualityMetrics = metrics.filter(m => m.evaluatorKind === 'rule' && m.metric !== 'knownErrorRecall' && m.metric !== 'falseAlarmRate');
    const regressedMetrics = metrics.filter(m => m.evaluatorKind === 'rule' && m.metric !== 'falseAlarmRate' && m.status === 'worse');
    const improvedMetrics = metrics.filter(m => m.evaluatorKind === 'rule' && m.metric !== 'falseAlarmRate' && m.status === 'better');
    const unknownQuality = metrics.some(m => m.evaluatorKind === 'rule' && m.status === 'unknown');

    let qualityVerdict: CandidateComparison['qualityVerdict'];
    if (inconclusiveReasons.length > 0) qualityVerdict = 'inconclusive';
    else if (regressions.length > 0 || regressedMetrics.some(m => qualityMetrics.includes(m))) qualityVerdict = improvedMetrics.length > 0 || improvements.length > 0 ? 'mixed' : 'regressed';
    else if (improvedMetrics.some(m => qualityMetrics.includes(m)) || improvements.length > 0) qualityVerdict = 'improved';
    else if (unknownQuality) qualityVerdict = 'inconclusive';
    else qualityVerdict = 'same';

    summary.candidates.push({
      runId: cand.runId,
      configId: cand.configId,
      label: cand.config.label ?? null,
      configType: cand.config.configType,
      cacheState: candManifest.cacheState,
      gateVerdict: cand.gate.verdict,
      humanReviewPending,
      configDelta: delta,
      metrics,
      latencyComparable,
      latencyNote: latencyComparable ? `两侧 cacheState 均为 ${candManifest.cacheState}，耗时可比较` : `cacheState 不同（${baseManifest.cacheState} vs ${candManifest.cacheState}），耗时行标 not-comparable，不参与优劣判定`,
      regressions, improvements, stillFailing,
      qualityVerdict,
      inconclusiveReasons,
    });
  }

  const verdicts = summary.candidates.map(c => c.qualityVerdict);
  summary.verdict = verdicts.includes('regressed') ? 'regressed'
    : verdicts.includes('inconclusive') ? 'inconclusive'
    : verdicts.includes('mixed') ? 'mixed'
    : verdicts.includes('improved') ? 'improved'
    : 'same';
  summary.note = '质量维度取 rule 评估器；模型裁判与人工评分另行列示，不混入本对比结论。';
  return summary;
}

export function comparisonToMarkdown(report: ComparisonReport): string {
  const fmt = (v: number | null, d = 4): string => (v === null ? 'unknown' : typeof v === 'number' ? (Number.isInteger(v) ? String(v) : v.toFixed(d)) : String(v));
  const lines = [
    `# 基准对比报告 · ${report.compareId}`,
    '',
    `- 数据集：${report.datasetVersion}（${report.datasetHash}）`,
    `- 基线：${report.baseline.runId}（${report.baseline.configId}，${report.baseline.configType}，cache=${report.baseline.cacheState}，门禁=${report.baseline.gateVerdict}）`,
    `- 结论：**${report.verdict}**${report.insufficient_configs ? '（insufficient_configs：不足两个配置）' : ''}`,
    `- 说明：${report.note}`,
    '',
  ];
  if (report.insufficient_configs) return `${lines.join('\n')}\n`;
  for (const c of report.candidates) {
    lines.push(`## 候选：${c.runId}（${c.configId}${c.label ? ' · ' + c.label : ''}）`, '');
    lines.push(`- 声明配置类型：${c.configType}；实际变化：${c.configDelta.actualChangedKinds.join(', ') || '无'}；类型声明与实际一致：${c.configDelta.typeMatchesChange ? '是' : '否'}`);
    lines.push(`- 配置差异：模型 ${c.configDelta.changes.model.from} → ${c.configDelta.changes.model.to}；提示词 ${c.configDelta.changes.prompt.from} → ${c.configDelta.changes.prompt.to}；参数变化 ${c.configDelta.changes.params.map(p => `${p.key}: ${String(p.from)} → ${String(p.to)}`).join('；') || '无'}`);
    lines.push(`- 门禁：${c.gateVerdict}；质量对比结论：**${c.qualityVerdict}**；耗时可比性：${c.latencyNote}`);
    lines.push(`- 人工复核：${c.humanReviewPending ? '**pending_review**（人工评分未录齐，门禁不得报 pass；不改变规则层质量对比结论）' : '无待复核项'}`);
    if (c.inconclusiveReasons.length) lines.push(`- inconclusive 原因：${c.inconclusiveReasons.join('；')}`);
    lines.push('', '| 指标 | 基线 | 候选 | 差值(候选-基线) | 判定 | 评价者 |', '|---|---|---|---|---|---|');
    for (const m of c.metrics) lines.push(`| ${m.label} (${m.metric}) | ${fmt(m.baseline)} | ${fmt(m.candidate)} | ${m.delta === null ? 'unknown' : (m.delta >= 0 ? '+' : '') + fmt(m.delta)} | ${m.status} | ${m.evaluatorKind} |`);
    lines.push('');
    lines.push(`- 退化样本（${c.regressions.length}）：${c.regressions.map(s => `${s.sampleId}(${s.kinds.join('/')})`).join('、') || '无'}`);
    lines.push(`- 改进样本（${c.improvements.length}）：${c.improvements.map(s => s.sampleId).join('、') || '无'}`);
    lines.push(`- 仍失败（${c.stillFailing.length}）：${c.stillFailing.map(s => `${s.sampleId}(${s.kinds.join('/')})`).join('、') || '无'}`);
    lines.push('');
  }
  return `${lines.join('\n')}\n`;
}

async function writeAtomic(path: string, content: string): Promise<void> {
  const temporary = `${path}.tmp`;
  await writeFile(temporary, content, 'utf8');
  await rename(temporary, path);
}

/** 落盘对比报告：<storageDir>/comparisons/<compareId>.json 与 .md（原子写）。 */
export async function writeComparison(report: ComparisonReport, storageDir: string): Promise<{ jsonPath: string; mdPath: string }> {
  const dir = join(storageDir, 'comparisons');
  await mkdir(dir, { recursive: true });
  const jsonPath = join(dir, `${report.compareId}.json`);
  const mdPath = join(dir, `${report.compareId}.md`);
  await writeAtomic(jsonPath, `${JSON.stringify(report, null, 2)}\n`);
  await writeAtomic(mdPath, comparisonToMarkdown(report));
  return { jsonPath, mdPath };
}
