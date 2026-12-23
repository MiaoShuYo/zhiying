/**
 * #372 基准库 P2 单测：对比报告（同哈希校验/指标判定/退化样本/冷热不可比/不足两配置）、人工评分与仲裁、模型裁判分开、人工复核门 pending_review、落盘。
 * 只用合成/夹具生成器，不发起真实模型调用。
 * 运行：pnpm exec tsx --tsconfig apps/web/tsconfig.json --test apps/web/test/bench-p2.test.ts
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BenchCompareError, compareRuns, comparisonToMarkdown, datasetV1, freshDatasetV1, runBenchmark, summarizeHumanReview, summarizeModelEval, validateRating, writeComparison,
  type BenchConfig, type BenchGenerator, type BenchRating, type BenchSample, type BenchArbitration, type RunArtifacts, type RunSnapshot,
} from '../src/lib/bench/index';

function textLength(text: string): number {
  return [...text].length;
}
function perfectText(sample: BenchSample): string {
  const tokens = sample.expected.mustInclude;
  if (sample.constraints.format === 'json') {
    const keys = sample.constraints.jsonRequiredKeys ?? [];
    const record: Record<string, unknown> = {};
    keys.forEach((key, index) => { record[key] = index === 0 ? tokens.join(' ') : 'ok'; });
    return JSON.stringify(record);
  }
  let body = `${tokens.join('；')}。`;
  const [min] = sample.constraints.lenRange ?? [1, 100000];
  const filler = '合成参考输出用于基准规则自检。';
  while (textLength(body) < min) body += filler;
  return body;
}
function makeGenerator(overrides: Record<string, string> = {}): BenchGenerator {
  return async ({ sample, config }) => {
    const text = overrides[sample.sampleId] ?? perfectText(sample);
    return { text, latencyMs: 400 + sample.sampleId.length, loadMs: config.cacheState === 'cold' ? 8000 : null, usage: { promptTokens: 100, evalTokens: 40 }, seedSupported: true };
  };
}
function baseConfig(over: Partial<BenchConfig> = {}): BenchConfig {
  return {
    configId: 'cfg-base', configType: 'model', label: '基线模型', provider: 'mock', providerVersion: '0.0.1', model: 'synthetic-base', modelVersion: '1',
    promptId: 'qa-prompt', promptVersion: '1', promptTemplate: '请按材料作答：\n{{input}}',
    params: { temperature: 0, topP: 1, numCtx: 4096, maxTokens: 512, seed: 42 }, cacheState: 'warm', ...over,
  };
}
function snapshot(artifacts: RunArtifacts): RunSnapshot {
  return { manifest: artifacts.manifest, report: artifacts.report, results: artifacts.results };
}
async function run(config: BenchConfig, overrides: Record<string, string> = {}): Promise<RunArtifacts> {
  return runBenchmark({ dataset: datasetV1, config, generate: makeGenerator(overrides) });
}
const sampleIds = datasetV1.samples.map(s => s.sampleId);

test('#372-P2 对比：候选修复基线遗漏 → improved；指标 better 且改进样本为 td-001', async () => {
  const baseline = await run(baseConfig({ configId: 'cfg-a' }), { 'td-001': 'Cache-Control: max-age=60 表示资源可被缓存 60 秒，过期后需要重新验证。' });
  const candidate = await run(baseConfig({ configId: 'cfg-b', model: 'synthetic-candidate', label: '候选模型' }));
  const cmp = compareRuns({ baseline: snapshot(baseline), candidates: [snapshot(candidate)], options: { compareId: 'cmp-test-improved', now: () => new Date('2026-12-23T13:00:00Z') } });
  assert.equal(cmp.verdict, 'improved');
  assert.equal(cmp.insufficient_configs, false);
  const c = cmp.candidates[0]!;
  assert.equal(c.qualityVerdict, 'improved');
  assert.equal(c.configDelta.changes.model.changed, true);
  assert.deepEqual(c.configDelta.actualChangedKinds, ['model']);
  assert.equal(c.configDelta.typeMatchesChange, true);
  assert.deepEqual(c.improvements.map(s => s.sampleId), ['td-001']);
  assert.deepEqual(c.regressions, []);
  const fid = c.metrics.find(m => m.metric === 'sourceFidelity')!;
  assert.equal(fid.status, 'better');
  assert.ok((fid.delta ?? 0) > 0);
  const omi = c.metrics.find(m => m.metric === 'omissionRate')!;
  assert.equal(omi.status, 'better');
  const struct = c.metrics.find(m => m.metric === 'structurePassRate')!;
  assert.equal(struct.status, 'same');
  const recall = c.metrics.find(m => m.metric === 'knownErrorRecall')!;
  assert.equal(recall.status, 'same');
  assert.equal(recall.evaluatorKind, 'rule');
  const md = comparisonToMarkdown(cmp);
  assert.ok(md.includes('退化样本（0）'));
  assert.ok(md.includes('改进样本（1）：td-001'));
  assert.ok(md.includes('mock/synthetic-base → mock/synthetic-candidate'));
});

test('#372-P2 对比：候选变差 → regressed 且退化样本清单定位到 td-004', async () => {
  const baseline = await run(baseConfig({ configId: 'cfg-a' }));
  const candidate = await run(baseConfig({ configId: 'cfg-b', model: 'synthetic-candidate' }), { 'td-004': 'HTTPS 使用 TLS 握手并校验证书。' });
  const cmp = compareRuns({ baseline: snapshot(baseline), candidates: [snapshot(candidate)] });
  assert.equal(cmp.verdict, 'regressed');
  const c = cmp.candidates[0]!;
  assert.deepEqual(c.regressions.map(s => s.sampleId), ['td-004']);
  assert.ok(c.regressions[0]!.kinds.includes('omission'));
  assert.equal(c.metrics.find(m => m.metric === 'sourceFidelity')!.status, 'worse');
  assert.equal(c.metrics.find(m => m.metric === 'omissionRate')!.status, 'worse');
  const md = comparisonToMarkdown(cmp);
  assert.ok(md.includes('退化样本（1）：td-004(omission)'));
});

test('#372-P2 对比：datasetHash 不一致必须拒绝；不足两个配置 → insufficient_configs 不伪造对比', async () => {
  const baseline = await run(baseConfig({ configId: 'cfg-a' }));
  const tampered = freshDatasetV1();
  tampered.samples = tampered.samples.filter(s => s.sampleId !== 'err-010');
  const other = await runBenchmark({ dataset: tampered, config: baseConfig({ configId: 'cfg-x' }), generate: makeGenerator() });
  assert.throws(() => compareRuns({ baseline: snapshot(baseline), candidates: [snapshot(other)] }), (error: unknown) => error instanceof BenchCompareError && error.code === 'dataset_mismatch');

  const single = compareRuns({ baseline: snapshot(baseline), candidates: [] });
  assert.equal(single.verdict, 'insufficient_configs');
  assert.equal(single.insufficient_configs, true);
  assert.deepEqual(single.candidates, []);
  assert.ok(comparisonToMarkdown(single).includes('insufficient_configs'));
});

test('#372-P2 对比：冷/热态不同 → 耗时行 not-comparable 且不参与优劣判定；同为 cold 才可比较', async () => {
  const warmBase = await run(baseConfig({ configId: 'cfg-warm', cacheState: 'warm' }));
  const coldCand = await run(baseConfig({ configId: 'cfg-cold', model: 'synthetic-candidate', cacheState: 'cold' }));
  const cmp = compareRuns({ baseline: snapshot(warmBase), candidates: [snapshot(coldCand)] });
  const c = cmp.candidates[0]!;
  assert.equal(c.latencyComparable, false);
  assert.ok(c.latencyNote.includes('not-comparable'));
  for (const metric of ['latency.inferMsP50', 'latency.inferMsP95', 'latency.loadMs']) {
    const row = c.metrics.find(m => m.metric === metric)!;
    assert.equal(row.status, 'not-comparable', `${metric} 应不可比`);
    assert.equal(row.baseline !== null || row.candidate !== null, true, '原始数值仍应展示');
  }
  assert.equal(c.qualityVerdict, 'same');
  assert.equal(cmp.verdict, 'same');

  const coldBase = await run(baseConfig({ configId: 'cfg-c1', cacheState: 'cold' }));
  const coldCand2 = await run(baseConfig({ configId: 'cfg-c2', model: 'synthetic-candidate', cacheState: 'cold' }));
  const cmp2 = compareRuns({ baseline: snapshot(coldBase), candidates: [snapshot(coldCand2)] });
  const c2 = cmp2.candidates[0]!;
  assert.equal(c2.latencyComparable, true);
  assert.equal(c2.metrics.find(m => m.metric === 'latency.loadMs')!.status, 'same');
  assert.equal(c2.metrics.find(m => m.metric === 'latency.loadMs')!.baseline, 8000);
  assert.equal(c2.metrics.find(m => m.metric === 'latency.loadMs')!.candidate, 8000);
});

test('#372-P2 配置类型如实标注：声明 prompt 但只改模型 → typeMatchesChange=false；改提示词 → prompt 变化 + params 变化', async () => {
  const baseline = await run(baseConfig({ configId: 'cfg-a', promptVersion: '1' }));
  const mislabeled = await run(baseConfig({ configId: 'cfg-b', configType: 'prompt', model: 'synthetic-candidate', promptVersion: '1' }));
  const cmp = compareRuns({ baseline: snapshot(baseline), candidates: [snapshot(mislabeled)] });
  assert.equal(cmp.candidates[0]!.configDelta.typeMatchesChange, false);
  assert.deepEqual(cmp.candidates[0]!.configDelta.actualChangedKinds, ['model']);

  const promptV2 = await run(baseConfig({ configId: 'cfg-p2', configType: 'prompt', promptVersion: '2', promptTemplate: '请逐步思考后给出最终答案：\n{{input}}', params: { temperature: 0.2, topP: 1, numCtx: 4096, maxTokens: 512, seed: 42 } }));
  const cmp2 = compareRuns({ baseline: snapshot(baseline), candidates: [snapshot(promptV2)] });
  const d2 = cmp2.candidates[0]!.configDelta;
  assert.equal(d2.typeMatchesChange, true);
  assert.ok(d2.actualChangedKinds.includes('prompt'));
  assert.ok(d2.actualChangedKinds.includes('params'));
  assert.ok(d2.changes.params.some(p => p.key === 'temperature' && p.from === 0 && p.to === 0.2));
});

function humanRating(over: Partial<BenchRating> & { runId: string; sampleId: string; rater: string; scores: BenchRating['scores'] }): BenchRating {
  const { rater, ...rest } = over;
  return { ratingId: over.ratingId ?? `${over.runId}-${over.sampleId}-${rater}`, evaluator: over.evaluator ?? { kind: 'human', id: rater }, createdAt: '2026-12-23T13:00:00.000Z', ...rest, runId: over.runId, sampleId: over.sampleId, scores: over.scores };
}

test('#372-P2 人工评分校验：越界/缺样本/重复/模型裁判缺 promptHash 均被拒', () => {
  const ok = humanRating({ runId: 'r1', sampleId: 'td-001', rater: 'qa-1', scores: { fidelity: 4, omission: 5, readability: null } });
  assert.deepEqual(validateRating(ok, datasetV1), []);
  assert.ok(validateRating({ ...ok, ratingId: 'x', scores: { fidelity: 6 } }, datasetV1).some(i => i.problem.includes('0–5')));
  assert.ok(validateRating({ ...ok, ratingId: 'x', sampleId: 'no-such' }, datasetV1).some(i => i.problem.includes('样本不存在')));
  assert.ok(validateRating({ ...ok, ratingId: 'x', evaluator: { kind: 'model', id: 'judge' } }, datasetV1).some(i => i.problem.includes('promptHash')));
  assert.ok(validateRating({ ...ok, ratingId: ok.ratingId } as BenchRating, datasetV1, [ok]).some(i => i.problem.includes('重复')));
  assert.ok(validateRating({ ...ok, ratingId: 'x', scores: { fidelity: null } }, datasetV1).some(i => i.problem.includes('至少给出一个')));
  assert.ok(validateRating({ ...ok, ratingId: 'x', scores: { fidelity: 4 }, evaluator: { kind: 'rule' as never, id: 'r' } }, datasetV1).some(i => i.problem.includes('human|model')));
});

test('#372-P2 人工双评：分差≤阈值不冲突、一致率/平均绝对差正确；分差>阈值 → conflict + disputed；仲裁后 resolved 并用仲裁分', () => {
  const runId = 'run-x';
  const base = [
    humanRating({ runId, sampleId: 'td-001', rater: 'qa-1', scores: { fidelity: 4, omission: 5, readability: 4 } }),
    humanRating({ runId, sampleId: 'td-001', rater: 'qa-2', scores: { fidelity: 5, omission: 5, readability: 3 } }),
    humanRating({ runId, sampleId: 'td-002', rater: 'qa-1', scores: { fidelity: 4, omission: 4, readability: null } }),
    humanRating({ runId, sampleId: 'td-002', rater: 'qa-2', scores: { fidelity: 2, omission: 4, readability: null } }),
  ];
  const summary = summarizeHumanReview({ dataset: datasetV1, runId, ratings: base, options: { conflictThreshold: 1 } });
  assert.equal(summary.totalHumanRatings, 4);
  assert.deepEqual(summary.raters, ['qa-1', 'qa-2']);
  assert.equal(summary.humanRatedSamples, 2);
  assert.equal(summary.doubleRatedSamples, 2);
  assert.equal(summary.conflicts.length, 1, '仅 td-002 fidelity 差 2 分 > 1 冲突');
  assert.equal(summary.conflicts[0]!.sampleId, 'td-002');
  assert.equal(summary.conflicts[0]!.dimension, 'fidelity');
  assert.equal(summary.conflicts[0]!.spread, 2);
  assert.equal(summary.conflicts[0]!.resolved, false);
  assert.deepEqual(summary.disputedSamples, ['td-002']);
  // 双评可比对维度：td-001 三个维度差 1/0/1 均 ≤1 一致；td-002 fidelity 差 2 不一致；omission 差 0 一致 → 5 对里 4 对一致
  assert.equal(summary.agreementRate, 0.8);
  assert.ok(Math.abs((summary.meanAbsDiff ?? -1) - (1 + 0 + 1 + 2 + 0) / 5) < 1e-12);
  assert.equal(summary.unknownScores, 2, 'readability 两次 null 记 unknown 不折 0');
  assert.equal(summary.byDimension.readability.numeric, 2);
  assert.equal(summary.byDimension.readability.unknown, 2);

  const arbitrations: BenchArbitration[] = [{ arbitrationId: 'arb-1', runId, sampleId: 'td-002', arbitrator: 'lead-qa', scores: { fidelity: 3 }, note: '取中', createdAt: '2026-12-23T13:05:00Z' }];
  const resolved = summarizeHumanReview({ dataset: datasetV1, runId, ratings: base, arbitrations, options: { conflictThreshold: 1 } });
  assert.equal(resolved.conflicts.length, 1);
  assert.equal(resolved.conflicts[0]!.resolved, true);
  assert.equal(resolved.conflicts[0]!.arbitratedScore, 3);
  assert.equal(resolved.conflicts[0]!.arbitrator, 'lead-qa');
  assert.deepEqual(resolved.disputedSamples, []);
  assert.equal(resolved.resolvedByArbitration, 1);
  // 仲裁后最终均值：fidelity = (td-001 均值 4.5 + td-002 仲裁 3)/2 = 3.75；未仲裁的 omission 照常均值；readability 只按有效 3.5
  assert.equal(resolved.resolvedMean.fidelity, 3.75);
  assert.equal(resolved.resolvedMean.readability, 3.5);

  // 他人 run 的评分/仲裁不串台
  const other = summarizeHumanReview({ dataset: datasetV1, runId: 'run-other', ratings: base, arbitrations });
  assert.equal(other.totalHumanRatings, 0);
  assert.equal(other.humanCoverage, 0);
  assert.equal(other.agreementRate, null);
});

test('#372-P2 人工复核门：覆盖不足或存在未仲裁分歧 → pending_review → inconclusive 不算 pass；补仲裁/满足覆盖后 pass', async () => {
  const cfg = baseConfig({ configId: 'cfg-human' });
  const runId = 'run-human-1';
  // 1) 开启人工复核门（要求覆盖≥1.0）但无评分 → inconclusive
  const noRatings = await runBenchmark({ dataset: datasetV1, config: cfg, generate: makeGenerator(), runId, thresholds: { humanReviewMinCoverage: 1 }, ratings: [] });
  assert.equal(noRatings.report.gate.verdict, 'inconclusive');
  assert.equal(noRatings.report.gate.passed, false);
  assert.ok(noRatings.report.gate.inconclusive.some(i => i.metric === 'humanReviewCoverage' && i.reason.includes('pending_review')));

  // 2) 只评了 2 个样本 → 覆盖率 2/30 不足；且 td-002 有未仲裁分歧
  const partial = [
    humanRating({ runId, sampleId: 'td-001', rater: 'qa-1', scores: { fidelity: 4 } }),
    humanRating({ runId, sampleId: 'td-001', rater: 'qa-2', scores: { fidelity: 4 } }),
    humanRating({ runId, sampleId: 'td-002', rater: 'qa-1', scores: { fidelity: 4 } }),
    humanRating({ runId, sampleId: 'td-002', rater: 'qa-2', scores: { fidelity: 2 } }),
  ];
  const partialRun = await runBenchmark({ dataset: datasetV1, config: cfg, generate: makeGenerator(), runId, thresholds: { humanReviewMinCoverage: 1 }, ratings: partial });
  assert.equal(partialRun.report.gate.verdict, 'inconclusive');
  assert.equal(partialRun.report.gate.passed, false);
  assert.ok(partialRun.report.gate.inconclusive.some(i => i.metric === 'humanReviewCoverage'));
  assert.ok(partialRun.report.gate.inconclusive.some(i => i.metric === 'humanReviewDisputes' && i.reason.includes('td-002')));
  assert.equal(partialRun.report.review!.disputedSamples[0], 'td-002');
  assert.equal(partialRun.report.evaluators.human.status, 'rated');

  // 3) 全 30 样本双评一致 + td-002 仲裁 → pass
  const full: BenchRating[] = [];
  for (const sampleId of sampleIds) {
    full.push(humanRating({ runId, sampleId, rater: 'qa-1', scores: { fidelity: 4, omission: 5, readability: 4 } }));
    full.push(humanRating({ runId, sampleId, rater: 'qa-2', scores: { fidelity: sampleId === 'td-002' ? 2 : 4, omission: 5, readability: 4 } }));
  }
  const arbitrations: BenchArbitration[] = [{ arbitrationId: 'arb-td-002', runId, sampleId: 'td-002', arbitrator: 'lead-qa', scores: { fidelity: 3 }, createdAt: '2026-12-23T13:10:00Z' }];
  const fullRun = await runBenchmark({ dataset: datasetV1, config: cfg, generate: makeGenerator(), runId, thresholds: { humanReviewMinCoverage: 1 }, ratings: full, arbitrations });
  assert.equal(fullRun.report.review!.humanCoverage, 1);
  assert.deepEqual(fullRun.report.review!.disputedSamples, []);
  assert.equal(fullRun.report.gate.verdict, 'pass');
  assert.equal(fullRun.report.gate.passed, true);
  assert.equal(fullRun.report.gate.inconclusive.length, 0);
});

test('#372-P2 模型裁判单独聚合：不混入人工一致率、不覆盖规则结论；null 分记 unknown 不折 0', async () => {
  const runId = 'run-model-judge';
  const cfg = baseConfig({ configId: 'cfg-judge' });
  const ratings: BenchRating[] = [
    humanRating({ runId, sampleId: 'td-001', rater: 'qa-1', scores: { fidelity: 4, omission: 4 } }),
    humanRating({ runId, sampleId: 'td-001', rater: 'qa-2', scores: { fidelity: 4, omission: 4 } }),
    { ratingId: 'm1', runId, sampleId: 'td-001', evaluator: { kind: 'model', id: 'judge-a', version: '1', promptHash: 'sha256:abc' }, scores: { fidelity: 3, omission: null }, createdAt: '2026-12-23T13:00:00Z' },
    { ratingId: 'm2', runId, sampleId: 'td-002', evaluator: { kind: 'model', id: 'judge-a', version: '1', promptHash: 'sha256:abc' }, scores: { fidelity: 5, omission: 4 }, createdAt: '2026-12-23T13:00:00Z' },
  ];
  const runResult = await runBenchmark({ dataset: datasetV1, config: cfg, generate: makeGenerator(), runId, ratings });
  assert.equal(runResult.report.evaluators.model.status, 'rated');
  assert.equal(runResult.report.evaluators.human.status, 'rated');
  const model = runResult.report.modelEval!;
  assert.equal(model.totalModelRatings, 2);
  assert.equal(model.unknownScores, 1);
  assert.equal(model.byEvaluator.length, 1);
  assert.equal(model.byEvaluator[0]!.id, 'judge-a');
  assert.equal(model.byEvaluator[0]!.promptHash, 'sha256:abc');
  assert.equal(model.byEvaluator[0]!.byDimension.fidelity.mean, 4);
  assert.equal(model.byEvaluator[0]!.byDimension.omission.mean, 4, 'null 的 omission 不计入均值也不折 0');
  assert.equal(model.byEvaluator[0]!.byDimension.omission.unknown, 1);
  // 人工一致率只由两位人类评审决定（2 维度差 0 → 1.0），不受模型裁判影响
  assert.equal(runResult.report.review!.agreementRate, 1);
  assert.equal(runResult.report.review!.meanAbsDiff, 0);
  assert.equal(runResult.report.review!.totalHumanRatings, 2);
  assert.equal(runResult.report.gate.verdict, 'pass', '模型裁判不覆盖规则门禁');

  // 默认不传评分：evaluators 仍是 not-run，P1 行为不变
  const plain = await run(baseConfig({ configId: 'cfg-plain' }));
  assert.equal(plain.report.evaluators.human.status, 'not-run');
  assert.equal(plain.report.evaluators.model.status, 'not-run');
  assert.equal(plain.report.review, undefined);
  assert.equal(plain.report.modelEval, undefined);

  // 跨 run：仅 runId 匹配的评分计入
  const summary = summarizeModelEval(ratings, 'another-run');
  assert.equal(summary.totalModelRatings, 0);
});

test('#372-P2 对比报告落盘：comparisons/<id>.json 与 .md 原子写入、可回读；report.md 含人工复核与模型裁判段', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bench-372-p2-'));
  try {
    const runId = 'run-base-write';
    const ratings: BenchRating[] = [
      humanRating({ runId, sampleId: 'td-001', rater: 'qa-1', scores: { fidelity: 4, omission: 5 } }),
      humanRating({ runId, sampleId: 'td-001', rater: 'qa-2', scores: { fidelity: 4, omission: 4 } }),
      { ratingId: 'mj-1', runId, sampleId: 'td-001', evaluator: { kind: 'model', id: 'judge-a', version: '1', promptHash: 'sha256:abc' }, scores: { fidelity: 3 }, createdAt: '2026-12-23T13:00:00Z' },
    ];
    const baseline = await runBenchmark({ dataset: datasetV1, config: baseConfig({ configId: 'cfg-a' }), generate: makeGenerator(), storageDir: dir, runId: 'run-base-write', ratings, thresholds: { humanReviewMinCoverage: 0.0 } });
    const candidate = await runBenchmark({ dataset: datasetV1, config: baseConfig({ configId: 'cfg-b', model: 'synthetic-candidate' }), generate: makeGenerator(), storageDir: dir, runId: 'run-cand-write' });
    const reportMd = readFileSync(join(dir, 'runs', 'run-base-write', 'report.md'), 'utf8');
    assert.ok(reportMd.includes('人工复核（evaluator kind=human）'));
    assert.ok(reportMd.includes('模型裁判（evaluator kind=model'));
    assert.ok(reportMd.includes('一致率'));
    const reportJson = JSON.parse(readFileSync(join(dir, 'runs', 'run-base-write', 'report.json'), 'utf8'));
    assert.equal(reportJson.review.humanRatedSamples, 1);
    assert.equal(reportJson.modelEval.totalModelRatings, 1);

    const cmp = compareRuns({ baseline: snapshot(baseline), candidates: [snapshot(candidate)], options: { compareId: 'cmp-p2-write' } });
    const paths = await writeComparison(cmp, dir);
    assert.ok(existsSync(paths.jsonPath));
    assert.ok(existsSync(paths.mdPath));
    assert.deepEqual(readdirSync(join(dir, 'comparisons')).sort(), ['cmp-p2-write.json', 'cmp-p2-write.md']);
    assert.deepEqual(JSON.parse(readFileSync(paths.jsonPath, 'utf8')), cmp);
    assert.equal(cmp.verdict, 'same');
    assert.ok(readFileSync(paths.mdPath, 'utf8').includes('基准对比报告'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
