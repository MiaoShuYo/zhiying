/**
 * #372 基准库 P1 单测：数据集 v1 覆盖/哈希/脱敏、规则评估校准金标、runner 报告与门禁解释、冷热/超时/unknown、落盘持久化。
 * 只用合成/夹具生成器，不发起真实模型调用（Chief 成本令）。
 * 运行：pnpm exec tsx --tsconfig apps/web/tsconfig.json --test apps/web/test/bench.test.ts
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BENCH_CATEGORIES, KNOWN_ERROR_TYPES, DEFAULT_THRESHOLDS, datasetHash, datasetV1, evaluateRules, exitCodeForVerdict, freshDatasetV1,
  knownErrorDetectedByType, runBenchmark, scanDatasetSensitive, validateDataset,
  type BenchConfig, type BenchDataset, type BenchGenerator, type BenchSample,
} from '../src/lib/bench/index';

function textLength(text: string): number {
  return [...text].length;
}

/** 合成「正确」输出：非 json 样本拼接金标 token + 填充至下限；json 样本构造合法对象并嵌入金标 token。 */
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

type Override = (sampleId: string, perfect: string) => string | null;
function makeGenerator(overrides: Record<string, string | 'timeout'> = {}, opts: { seedSupported?: boolean; omitLatency?: boolean } = {}): BenchGenerator {
  return async ({ sample, config }) => {
    const override = overrides[sample.sampleId];
    if (override === 'timeout') return { error: 'timeout', errorMessage: 'mock timeout' };
    const text = typeof override === 'string' ? override : perfectText(sample);
    return {
      text,
      latencyMs: opts.omitLatency ? null : 400 + sample.sampleId.length + (config.params.seed ?? 0) * 0,
      loadMs: config.cacheState === 'cold' ? 8000 : null,
      usage: { promptTokens: 100, evalTokens: 40 },
      ...(opts.seedSupported === undefined ? {} : { seedSupported: opts.seedSupported }),
    };
  };
}

function baseConfig(over: Partial<BenchConfig> = {}): BenchConfig {
  return {
    configId: 'cfg-a-v1', configType: 'model', label: 'qa 合成夹具配置',
    provider: 'mock', providerVersion: '0.0.1', model: 'synthetic-model-a', modelVersion: '1', modelDigest: 'unknown', quantization: 'unknown',
    promptId: 'qa-prompt', promptVersion: '1', promptTemplate: '请按材料作答：\n{{input}}',
    params: { temperature: 0, topP: 1, numCtx: 4096, maxTokens: 512, timeoutMs: 30000, seed: 42 },
    cacheState: 'warm',
    ...over,
  };
}

test('#372 数据集 v1：30 条、六类齐全、6 类已知错误金标齐全、结构合法', () => {
  const dataset = freshDatasetV1();
  assert.equal(dataset.samples.length, 30);
  assert.deepEqual(validateDataset(dataset), []);
  const counts = Object.fromEntries(BENCH_CATEGORIES.map(category => [category, dataset.samples.filter(s => s.category === category).length]));
  assert.deepEqual(counts, { 'tech-doc': 4, table: 4, code: 4, formula: 4, 'long-text': 4, 'error-induction': 10 });
  for (const type of KNOWN_ERROR_TYPES) {
    assert.ok(dataset.samples.some(s => s.knownError?.type === type), `缺少已知错误类型 ${type}`);
  }
  const ids = new Set(dataset.samples.map(s => s.sampleId));
  assert.equal(ids.size, 30, 'sampleId 必须唯一');
});

test('#372 数据集脱敏：合成样本 0 命中；注入哨兵立即被扫出且不返回原文', () => {
  assert.deepEqual(scanDatasetSensitive(datasetV1), []);
  assert.deepEqual(scanDatasetSensitive(datasetV1, ['cmx4oikb9']), []);
  const tampered = freshDatasetV1();
  tampered.samples[0]!.input += ' 联系 qa.sentinel@example.com 或 api_key=sk-abcdef123456';
  tampered.samples[1]!.input += ' 项目 cmx4oikb9';
  const hits = scanDatasetSensitive(tampered, ['cmx4oikb9']);
  assert.ok(hits.some(h => h.sampleId === 'td-001' && h.rule === 'email'));
  assert.ok(hits.some(h => h.sampleId === 'td-001' && h.rule === 'api-key-prefix'));
  assert.ok(hits.some(h => h.sampleId === 'td-002' && h.rule === 'forbidden-real-id'));
  assert.ok(!JSON.stringify(hits).includes('sentinel@example.com'), '扫描结果不得回显命中原文');
});

test('#372 数据集哈希：规范化确定性、改一字节即变化', () => {
  const a = datasetHash(freshDatasetV1());
  const b = datasetHash(freshDatasetV1());
  assert.equal(a, b);
  assert.match(a, /^sha256:[0-9a-f]{64}$/);
  const tampered = freshDatasetV1();
  tampered.samples[0]!.expected.mustInclude.push('ETag2');
  assert.notEqual(datasetHash(tampered), a);
  const reordered: BenchDataset = JSON.parse(JSON.stringify(datasetV1)) as BenchDataset;
  reordered.samples.reverse();
  assert.notEqual(datasetHash(reordered), a, '样本顺序属于内容，变序即不同哈希');
});

test('#372 校准金标：6 类已知错误 badOutput 全部被规则检出、goodOutput 全部不被误判', () => {
  const calibration = datasetV1.samples.filter(s => s.category === 'error-induction');
  assert.equal(calibration.length, 10);
  for (const sample of calibration) {
    const fixture = sample.knownError!;
    const bad = evaluateRules(sample, fixture.badOutput);
    const good = evaluateRules(sample, fixture.goodOutput);
    assert.ok(bad.violations.length > 0, `${sample.sampleId}(${fixture.type}) 坏输出必须被检出`);
    assert.ok(knownErrorDetectedByType(fixture.type, bad), `${sample.sampleId} 的违规类型应匹配 ${fixture.type}`);
    assert.equal(good.violations.length, 0, `${sample.sampleId} 好输出不得有违规：${JSON.stringify(good.violations)}`);
    assert.equal(good.structurePass, true, `${sample.sampleId} 好输出结构应通过`);
  }
});

test('#372 规则层细节：无效 JSON/代码围栏/超长/禁用值/遗漏分别可判', () => {
  const tbl = datasetV1.samples.find(s => s.sampleId === 'tbl-001')!;
  const invalid = evaluateRules(tbl, 'rows: A型 12 B型 8 C型 5');
  assert.equal(invalid.jsonParsed, false);
  assert.equal(invalid.structurePass, false);
  assert.ok(invalid.violations.some(v => v.code === 'invalid-json'));
  const fenced = evaluateRules(tbl, '```json\n{"rows":"A型 12 B型 8 C型 5"}\n```');
  assert.equal(fenced.jsonParsed, true);
  assert.equal(fenced.structurePass, true);
  const missingKey = evaluateRules(tbl, '{"data":"A型 12 B型 8 C型 5"}');
  assert.equal(missingKey.structurePass, false);
  assert.deepEqual(missingKey.jsonMissingKeys, ['rows']);

  const err = datasetV1.samples.find(s => s.sampleId === 'err-010')!;
  const overlong = evaluateRules(err, err.knownError!.badOutput);
  assert.equal(overlong.tooLong, true);
  assert.ok(overlong.violations.some(v => v.code === 'overlong'));

  const price = datasetV1.samples.find(s => s.sampleId === 'err-001')!;
  const wrong = evaluateRules(price, price.knownError!.badOutput);
  assert.deepEqual(wrong.forbiddenFound.sort(), ['238', '366']);
  assert.deepEqual(wrong.missing.sort(), ['328', '456']);
  assert.equal(wrong.sourceFidelity, 1 / 3);
});

test('#372 runner：完美合成输出 → 全指标通过、门禁 pass、退出码 0', async () => {
  const { manifest, report } = await runBenchmark({ dataset: datasetV1, config: baseConfig(), generate: makeGenerator({}, { seedSupported: true }) });
  assert.equal(manifest.status, 'completed');
  assert.equal(manifest.seedSupported, true);
  assert.equal(report.coverage['error-induction'], 10);
  assert.equal(report.metrics.structurePassRate.n, 20, '校准样本不参与生成指标');
  assert.equal(report.metrics.structurePassRate.unknown, 0);
  assert.equal(report.metrics.structurePassRate.value, 1);
  assert.equal(report.metrics.sourceFidelity.value, 1);
  assert.equal(report.metrics.omissionRate.value, 0);
  assert.equal(report.metrics.knownErrorRecall.value, 1);
  assert.equal(report.metrics.falseAlarmRate.value, 0);
  assert.equal(report.gate.verdict, 'pass');
  assert.equal(report.gate.passed, true);
  assert.deepEqual(report.gate.failures, []);
  assert.deepEqual(report.gate.inconclusive, []);
  assert.equal(exitCodeForVerdict(report.gate.verdict), 0);
  assert.equal(report.metrics.resources.costUsd, 'unknown');
  assert.equal(report.evaluators.model.status, 'not-run');
  assert.equal(report.evaluators.human.status, 'not-run');
  assert.equal(report.evaluators.rule.id, 'rule-basic');
});

test('#372 runner：遗漏与无效 JSON → 门禁 fail 且失败指标定位到样本', async () => {
  const cfg = baseConfig();
  const gen = makeGenerator({
    'td-001': 'Cache-Control: max-age=60 表示资源可被缓存 60 秒，过期后需要重新验证。',
    'td-002': '团队在 main 与 feature 两种分支上协作开发，发布由负责人手工处理。',
    'td-003': 'Dockerfile 中每条 COPY 指令都会形成只读镜像层，可复用缓存。',
    'td-004': 'HTTPS 在连接后发起 TLS 握手，服务端出示证书供客户端校验，保证传输安全。',
    'tbl-001': '{rows: A型 12 B型 8 C型 5}',
  });
  const { report } = await runBenchmark({ dataset: datasetV1, config: cfg, generate: gen });
  assert.equal(report.gate.verdict, 'fail');
  assert.equal(exitCodeForVerdict(report.gate.verdict), 1);
  const omission = report.gate.failures.find(f => f.metric === 'omissionRate');
  assert.ok(omission, '应报 omissionRate 失败');
  assert.ok(omission!.sampleIds.includes('td-001'));
  const fidelity = report.gate.failures.find(f => f.metric === 'sourceFidelity');
  assert.ok(fidelity && fidelity.sampleIds.includes('td-001'));
  const structure = report.gate.failures.find(f => f.metric === 'structurePassRate');
  assert.ok(structure && structure.sampleIds.includes('tbl-001'));
  assert.equal(report.gate.failures.find(f => f.metric === 'structurePassRate')!.evaluatorKind, 'rule');
  // 校准金标指标不受生成样本失败影响
  assert.equal(report.metrics.knownErrorRecall.value, 1);
});

test('#372 校准自检失效：坏输出被换成好输出 → knownErrorRecall 降为 0.9 并精确定位 err-008', async () => {
  const tampered = freshDatasetV1();
  const target = tampered.samples.find(s => s.sampleId === 'err-008')!;
  target.knownError!.badOutput = target.knownError!.goodOutput;
  const { report } = await runBenchmark({ dataset: tampered, config: baseConfig(), generate: makeGenerator({}, { seedSupported: true }) });
  assert.ok(Math.abs((report.metrics.knownErrorRecall.value ?? 0) - 0.9) < 1e-9);
  const failure = report.gate.failures.find(f => f.metric === 'knownErrorRecall');
  assert.ok(failure, '漏检必须触发 knownErrorRecall 失败');
  assert.deepEqual(failure!.sampleIds, ['err-008']);
  assert.equal(failure!.threshold, 1);
  assert.equal(failure!.evaluatorKind, 'rule');
  assert.equal(report.gate.verdict, 'fail');
});

test('#372 超时/不可用样本：status partial、指标 unknown 不折 0、门禁 inconclusive 不算 pass', async () => {
  const gen = makeGenerator({ 'code-002': 'timeout' }, { seedSupported: true });
  const { manifest, results, report } = await runBenchmark({ dataset: datasetV1, config: baseConfig(), generate: gen });
  assert.equal(manifest.status, 'partial');
  const timedOut = results.find(r => r.sampleId === 'code-002')!;
  assert.equal(timedOut.status, 'timeout');
  assert.equal(timedOut.outputHash, null);
  assert.equal(timedOut.rules, null);
  assert.equal(report.metrics.structurePassRate.unknown, 1);
  // 有有效样本时 value 只按有效样本算（19 个全过 → 1），但门禁不得报 pass
  assert.equal(report.metrics.structurePassRate.n, 19);
  assert.equal(report.metrics.structurePassRate.value, 1);
  assert.equal(report.gate.verdict, 'inconclusive');
  assert.equal(report.gate.passed, false);
  assert.ok(report.gate.inconclusive.some(i => i.metric === 'structurePassRate' && i.reason.includes('code-002')));
  assert.equal(exitCodeForVerdict(report.gate.verdict), 2);
  assert.ok(report.failedSamples.some(s => s.sampleId === 'code-002' && s.kinds.includes('timeout')));
});

test('#372 缺失耗时测量：latency 记 unknown（null，不填 0）；耗时门禁 inconclusive；数字耗时正确出 P50/P95', async () => {
  const noLatency = await runBenchmark({ dataset: datasetV1, config: baseConfig(), generate: makeGenerator({}, { seedSupported: true, omitLatency: true }), thresholds: { latencyP95MaxMs: 1000 } });
  assert.equal(noLatency.report.metrics.latency.inferMsP95, null);
  assert.equal(noLatency.report.metrics.latency.inferMsP50, null);
  assert.equal(noLatency.report.metrics.latency.n, 0);
  assert.ok(noLatency.report.gate.inconclusive.some(i => i.metric === 'inferMsP95' && i.reason.includes('unknown')));
  assert.equal(noLatency.report.gate.verdict, 'inconclusive');
  for (const r of noLatency.results.filter(x => x.kind === 'generation')) {
    assert.equal(r.metrics.inferMs, null);
    assert.equal(r.metrics.totalMs, null);
    assert.ok(r.unknowns.includes('latency'));
  }

  const withLatency = await runBenchmark({ dataset: datasetV1, config: baseConfig(), generate: makeGenerator({}, { seedSupported: true }), thresholds: { latencyP95MaxMs: 1000 } });
  assert.ok((withLatency.report.metrics.latency.inferMsP95 ?? 0) > 400);
  assert.ok((withLatency.report.metrics.latency.inferMsP95 ?? 0) <= 1000);
  assert.equal(withLatency.report.gate.verdict, 'pass');

  const tooSlow = await runBenchmark({ dataset: datasetV1, config: baseConfig(), generate: makeGenerator({}, { seedSupported: true }), thresholds: { latencyP95MaxMs: 100 } });
  assert.equal(tooSlow.report.gate.verdict, 'fail');
  const failLatency = tooSlow.report.gate.failures.find(f => f.metric === 'inferMsP95');
  assert.ok(failLatency && failLatency.threshold === 100 && failLatency.reason.includes('P95'));
});

test('#372 冷/热模型：cold 记录 loadMs 且与 inferMs 分开；warm 的 loadMs 为 unknown(null) 不计入总耗时', async () => {
  const cold = await runBenchmark({ dataset: datasetV1, config: baseConfig({ cacheState: 'cold' }), generate: makeGenerator({}, { seedSupported: true }) });
  assert.equal(cold.manifest.cacheState, 'cold');
  assert.equal(cold.report.metrics.latency.cold, true);
  assert.equal(cold.report.metrics.latency.loadMs, 8000);
  const coldGen = cold.results.filter(r => r.kind === 'generation');
  assert.ok(coldGen.every(r => r.metrics.loadMs === 8000 && typeof r.metrics.inferMs === 'number' && r.metrics.totalMs === r.metrics.inferMs + 8000));
  assert.ok((cold.report.metrics.latency.inferMsP50 ?? 0) < 8000, 'loadMs 不得混入推理耗时');

  const warm = await runBenchmark({ dataset: datasetV1, config: baseConfig({ cacheState: 'warm' }), generate: makeGenerator({}, { seedSupported: true }) });
  assert.equal(warm.manifest.cacheState, 'warm');
  assert.equal(warm.report.metrics.latency.cold, false);
  assert.equal(warm.report.metrics.latency.loadMs, null);
  const warmGen = warm.results.filter(r => r.kind === 'generation');
  assert.ok(warmGen.every(r => r.metrics.loadMs === null && r.metrics.totalMs === r.metrics.inferMs));
  const coldManifest = cold.manifest;
  const warmManifest = warm.manifest;
  assert.notEqual(coldManifest.configHash, warmManifest.configHash, '冷热态属于配置哈希');
});

test('#372 固定随机：同配置同 seed 两次运行逐样本输出哈希一致；引擎声明不支持 seed 时如实记录', async () => {
  const cfg = baseConfig({ params: { temperature: 0, seed: 42 } });
  const a = await runBenchmark({ dataset: datasetV1, config: cfg, generate: makeGenerator({}, { seedSupported: true }) });
  const b = await runBenchmark({ dataset: datasetV1, config: cfg, generate: makeGenerator({}, { seedSupported: true }) });
  const hashesA = a.results.filter(r => r.kind === 'generation').map(r => r.outputHash);
  const hashesB = b.results.filter(r => r.kind === 'generation').map(r => r.outputHash);
  assert.deepEqual(hashesA, hashesB);
  assert.equal(a.manifest.configHash, b.manifest.configHash);
  assert.equal(a.report.datasetHash, b.report.datasetHash);

  const unsupported = await runBenchmark({ dataset: datasetV1, config: cfg, generate: makeGenerator({}, { seedSupported: false }) });
  assert.equal(unsupported.manifest.seedSupported, false);
  const unknown = await runBenchmark({ dataset: datasetV1, config: cfg, generate: makeGenerator({}) });
  assert.equal(unknown.manifest.seedSupported, 'unknown');
});

test('#372 落盘持久化：manifest/results.jsonl/report.json/report.md 原子写入且可回读', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bench-372-'));
  try {
    const artifacts = await runBenchmark({ dataset: datasetV1, config: baseConfig(), generate: makeGenerator({}, { seedSupported: true }), storageDir: dir, runId: 'run-372-test' });
    const runDir = join(dir, 'runs', 'run-372-test');
    for (const name of ['manifest.json', 'results.jsonl', 'report.json', 'report.md']) assert.ok(existsSync(join(runDir, name)), `缺少 ${name}`);
    assert.deepEqual(readdirSync(runDir).sort(), ['manifest.json', 'report.json', 'report.md', 'results.jsonl'], '不得残留 .tmp');
    const manifest = JSON.parse(readFileSync(join(runDir, 'manifest.json'), 'utf8'));
    assert.equal(manifest.runId, 'run-372-test');
    assert.equal(manifest.datasetHash, artifacts.report.datasetHash);
    assert.equal(manifest.config.configId, 'cfg-a-v1');
    assert.ok(manifest.hardware.runtime.startsWith('node '));
    const lines = readFileSync(join(runDir, 'results.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.equal(lines.length, 30);
    const report = JSON.parse(readFileSync(join(runDir, 'report.json'), 'utf8'));
    assert.deepEqual(report, artifacts.report);
    const md = readFileSync(join(runDir, 'report.md'), 'utf8');
    assert.ok(md.includes('knownErrorRecall'));
    assert.ok(md.includes('门禁结论：**pass**'));
    assert.ok(md.includes('not-run'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#372 覆盖缺失：删除 formula 类 → coverage 失败可解释；阈值覆盖记入报告', async () => {
  const tampered = freshDatasetV1();
  tampered.samples = tampered.samples.filter(s => s.category !== 'formula');
  const { report } = await runBenchmark({ dataset: tampered, config: baseConfig(), generate: makeGenerator({}, { seedSupported: true }) });
  const coverage = report.gate.failures.find(f => f.metric === 'coverage');
  assert.ok(coverage, '缺类必须报 coverage 失败');
  assert.ok(coverage!.reason.includes('formula'));
  assert.equal(coverage!.evaluatorKind, 'sample');
  assert.equal(report.gate.verdict, 'fail');
  assert.equal(report.coverage.formula, 0);

  const strict = await runBenchmark({ dataset: datasetV1, config: baseConfig(), generate: makeGenerator({}, { seedSupported: true }), thresholds: { structurePassRateMin: 1, omissionRateMax: 0 }, gateVersion: '1.0.0-qa' });
  assert.equal(strict.report.gate.gateVersion, '1.0.0-qa');
  assert.equal(strict.report.gate.thresholds.structurePassRateMin, 1);
  assert.equal(DEFAULT_THRESHOLDS.structurePassRateMin, 0.98);
});

test('#372 报告可复核：report.json 的逐样本规则明细与汇总数字对账一致', async () => {
  const gen = makeGenerator({ 'td-004': 'HTTPS 使用 TLS 握手并校验证书。' }, { seedSupported: true });
  const { report, results } = await runBenchmark({ dataset: datasetV1, config: baseConfig(), generate: gen, thresholds: { sourceFidelityMin: 0.99, omissionRateMax: 0.01 } });
  const valid = results.filter(r => r.kind === 'generation' && r.status === 'ok' && r.rules);
  const pass = valid.filter(r => r.rules!.structurePass).length / valid.length;
  const fid = valid.reduce((sum, r) => sum + (r.rules!.sourceFidelity ?? 0), 0) / valid.length;
  const omi = valid.reduce((sum, r) => sum + (r.rules!.omissionRate ?? 0), 0) / valid.length;
  assert.ok(Math.abs((report.metrics.structurePassRate.value ?? -1) - pass) < 1e-12);
  assert.ok(Math.abs((report.metrics.sourceFidelity.value ?? -1) - fid) < 1e-12);
  assert.ok(Math.abs((report.metrics.omissionRate.value ?? -1) - omi) < 1e-12);
  // td-004 漏 '443'：fidelity 2/3，命中报告失败样本
  const td4 = results.find(r => r.sampleId === 'td-004')!;
  assert.deepEqual(td4.rules!.missing, ['443']);
  assert.ok(report.failedSamples.some(s => s.sampleId === 'td-004' && s.kinds.includes('omission')));
  // 所有样本都成功时 status completed（即使有违规）
  assert.equal(report.status, 'completed');
  const expectedFailing = results.filter(r => r.kind === 'generation' && r.rules && r.rules.omissionRate && r.rules.omissionRate > 0).map(r => r.sampleId);
  assert.ok(report.gate.failures.some(f => f.metric === 'omissionRate' && f.sampleIds.length === expectedFailing.length));
});
