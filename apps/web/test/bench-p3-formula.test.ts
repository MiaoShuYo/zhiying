/**
 * #372 P3 规则校准单测：公式/格式等价归一（数值等价/运算符变体/上标/隐式乘法/JSON key-value），
 * 以及回归锚点 td-004 真遗漏不被洗掉、非公式样本保持字面匹配。
 * 运行：pnpm exec tsx --tsconfig apps/web/tsconfig.json --test apps/web/test/bench-p3-formula.test.ts
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  compareRuns, comparisonToMarkdown, datasetV1, evaluateRules, expressionsEquivalent, extractCandidateExpressions, formulaHit, formulaRightHandSide, normalizeFormulaText, runBenchmark,
  type BenchConfig, type BenchGenerator, type BenchSample,
} from '../src/lib/bench/index';

function sample(id: string): BenchSample {
  const found = datasetV1.samples.find(s => s.sampleId === id);
  assert.ok(found, `缺少样本 ${id}`);
  return found!;
}
const VARS = (id: string): string[] => sample(id).expected.formulaVariables ?? [];

test('#372-P3 归一化基础：运算符变体 ×÷、上标、** 幂、LaTeX 写法', () => {
  assert.equal(normalizeFormulaText('S = (a + b) × h ÷ 2'), 'S = (a + b) * h / 2');
  assert.equal(normalizeFormulaText('S = πr²'), 'S = πr^2');
  assert.equal(normalizeFormulaText('S = π × r²'), 'S = π * r^2');
  assert.equal(normalizeFormulaText('A = P * (1 + r) ** n'), 'A = P * (1 + r) ^ n');
  assert.equal(normalizeFormulaText('S = (a + b) \\times h \\div 2'), 'S = (a + b) * h / 2');
  assert.equal(formulaRightHandSide('S = (a + b) * h / 2'), '(a + b) * h / 2');
});

test('#372-P3 数值等价：math-001..004 的等价写法全部命中，错误公式仍不命中', () => {
  const cases: Array<{ id: string; hit: string[]; miss: string[] }> = [
    { id: 'math-001', hit: ['S = (a + b) × h ÷ 2', 'S = ((a + b) * h) / 2', 'S = (a + b) \\times h \\div 2', 'S = (a + b) * h * 0.5'], miss: ['S = (a + b) * h', 'S = a + b', 'S = a * b * h / 2'] },
    { id: 'math-002', hit: ['S = π * r^2', 'S = πr²', 'S = π * r * r', 'S = π × r²', 'S = r * r * π'], miss: ['S = 2 * π * r', 'S = π * r', 'S = 2 * π * r^2'] },
    { id: 'math-003', hit: ['F = ma', 'F = m * a', 'F = a × m'], miss: ['F = m / a', 'F = m + a', 'F = m * a * a'] },
    { id: 'math-004', hit: ['A = P * (1 + r) ^ n', 'A = P * (1 + r) ** n', 'A = P(1+r)^n', 'A = P * (1 + r)^n'], miss: ['A = P * (1 + r) * n', 'A = P * (1 + n) ^ r', 'A = P + r ^ n'] },
  ];
  for (const item of cases) {
    const vars = VARS(item.id);
    for (const candidate of item.hit) assert.ok(expressionsEquivalent(sample(item.id).expected.mustInclude[0]!, candidate, vars), `${item.id} 应命中等价式：${candidate}`);
    for (const candidate of item.miss) assert.equal(expressionsEquivalent(sample(item.id).expected.mustInclude[0]!, candidate, vars), false, `${item.id} 不应把错误式判等价：${candidate}`);
  }
});

test('#372-P3 整条规则：真模型输出里的等价式不再被误判遗漏；A 的 math-001 真错误仍缺失', () => {
  const b001 = evaluateRules(sample('math-001'), 'S = (a + b) × h ÷ 2');
  assert.deepEqual(b001.missing, []);
  assert.equal(b001.structurePass, true);
  const b002 = evaluateRules(sample('math-002'), 'S = π * r^2');
  assert.deepEqual(b002.missing, []);
  const b003 = evaluateRules(sample('math-003'), 'F = ma');
  assert.deepEqual(b003.missing, []);
  const b004 = evaluateRules(sample('math-004'), 'A = P * (1 + r) ^ n');
  assert.deepEqual(b004.missing, []);

  // A（instruct）实际输出是 JSON key/value：内容正确的 3 条命中，math-001 内容真错（少了 *h/2）仍然缺失
  assert.deepEqual(evaluateRules(sample('math-001'), '{"S": "a + b"}').missing, ['S = (a + b) * h / 2']);
  assert.deepEqual(evaluateRules(sample('math-002'), '{"S": "π * r * r"}').missing, []);
  assert.deepEqual(evaluateRules(sample('math-003'), '{"F": "m * a"}').missing, []);
  assert.deepEqual(evaluateRules(sample('math-004'), '{"A": "P * (1 + r)^n"}').missing, []);
});

test('#372-P3 候选提取：纯文本/带中文前后缀/代码围栏/JSON/多行均能提取表达式', () => {
  assert.deepEqual(extractCandidateExpressions('S = (a + b) × h ÷ 2', ['a', 'b', 'h']), ['(a + b) * h / 2']);
  assert.deepEqual(extractCandidateExpressions('```\nS = π * r^2\n```', ['r']), ['π * r^2']);
  assert.deepEqual(extractCandidateExpressions('{"S": "π * r * r"}', ['r']), ['π * r * r']);
  assert.deepEqual(extractCandidateExpressions('圆周长公式为 C = 2 * π * r。', ['r']), ['2 * π * r']);
  const list = extractCandidateExpressions('1. F = ma\n2. F = m * a', ['m', 'a']);
  assert.ok(list.includes('ma') && list.includes('m * a'));
  assert.deepEqual(extractCandidateExpressions('答案：不会做', ['r']), []);
  // 未知变量/语法错误不会被当成等价
  assert.equal(formulaHit('S = π * r * r', ['π * r * x'], ['r']), false);
  assert.equal(formulaHit('S = π * r * r', ['π * * r'], ['r']), false);
});

test('#372-P3 回归锚点 err-005（圆周长 vs 圆面积）：校准金标仍全检出、好输出不误判', () => {
  const err = sample('err-005');
  const bad = evaluateRules(err, err.knownError!.badOutput);
  assert.ok(bad.missing.includes('2 * π * r'));
  assert.deepEqual(bad.forbiddenFound, ['π * r * r']);
  assert.ok(bad.violations.some(v => v.code === 'forbidden-value'));
  const good = evaluateRules(err, err.knownError!.goodOutput);
  assert.equal(good.violations.length, 0);
  // 等价但正确的写法也不应被误判为禁用公式
  const goodAlt = evaluateRules(err, 'C = 2πr');
  assert.equal(goodAlt.violations.length, 0);
  // 用 LaTeX 面积式仍应被抓
  const badLatex = evaluateRules(err, 'C = \\pi r^2');
  assert.ok(badLatex.violations.length > 0);
});

test('#372-P3 回归锚点 td-004：真遗漏（A 缺 443 / B 未提 TLS）不被归一化洗掉，字面金标保持严格', () => {
  const td4 = sample('td-004');
  assert.equal(td4.expected.formulaVariables, undefined, 'td-004 不得进入公式等价模式');
  const aOut = '1. HTTPS 在 TCP 连接建立后通过 TLS 握手协议进行安全通信初始化；2. 服务端出示证书与公钥供客户端验证。';
  const aEval = evaluateRules(td4, aOut);
  assert.deepEqual(aEval.missing, ['443']);
  assert.equal(aEval.structurePass, true);
  assert.equal(aEval.sourceFidelity, 2 / 3);
  assert.ok(aEval.violations.some(v => v.code === 'missing-point' && v.detail.includes('443')));

  const bOut = '1. 服务器出示证书与公钥供客户端校验，保证传输安全。2. 通过默认使用 443 端口。';
  const bEval = evaluateRules(td4, bOut);
  assert.deepEqual(bEval.missing, ['TLS']);
  assert.ok(bEval.violations.some(v => v.code === 'missing-point' && v.detail.includes('TLS')));

  const good = evaluateRules(td4, 'HTTPS 先建立 TCP 连接，再发起 TLS 握手；服务端出示证书供客户端校验，默认端口 443。');
  assert.equal(good.violations.length, 0);
  // 运算符/全角归一化不会影响字面金标：全角 ４４３ 不能冒充 443
  const fullWidth = evaluateRules(td4, 'HTTPS 使用 TLS 握手，服务端出示证书，端口 ４４３。');
  assert.deepEqual(fullWidth.missing, ['443']);
});

test('#372-P3 非公式样本保持字面匹配：代码类/错误诱导类不被归一化放宽', () => {
  const code = sample('err-004');
  assert.equal(code.expected.formulaVariables, undefined);
  const bad = evaluateRules(code, code.knownError!.badOutput);
  assert.ok(bad.missing.includes('return n ** 2'));
  assert.ok(bad.forbiddenFound.includes('n * 2'));
  const good = evaluateRules(code, code.knownError!.goodOutput);
  assert.equal(good.violations.length, 0);
  // 代码空格/写法差异仍按字面金标判（不放宽）
  const alt = evaluateRules(code, 'def square(n):\n    return n*n');
  assert.ok(alt.missing.includes('return n ** 2'));

  const err8 = sample('err-008');
  assert.ok(evaluateRules(err8, err8.knownError!.badOutput).violations.some(v => v.code === 'invalid-json'));
  assert.equal(evaluateRules(err8, err8.knownError!.goodOutput).violations.length, 0);
});

test('#372-P3 人工复核 pending_review 不冒充 pass，也不把规则层质量对比拖成 inconclusive', async () => {
  const cfg = (id: string, model: string): BenchConfig => ({
    configId: id, configType: 'model', label: id, provider: 'mock', providerVersion: '0', model, modelVersion: '1', modelDigest: 'unknown', quantization: 'unknown',
    promptId: 'p', promptVersion: '1', promptTemplate: '{{input}}', params: { temperature: 0, seed: 42 }, cacheState: 'warm',
  });
  const gen = (omitTd001: boolean): BenchGenerator => async ({ sample }) => {
    const tokens = sample.expected.mustInclude;
    if (sample.constraints.format === 'json') {
      const keys = sample.constraints.jsonRequiredKeys ?? [];
      const record: Record<string, unknown> = {};
      keys.forEach((k, i) => { record[k] = i === 0 ? tokens.join(' ') : 'ok'; });
      return { text: JSON.stringify(record), latencyMs: 10, usage: { promptTokens: 10, evalTokens: 5 }, seedSupported: true };
    }
    let body = tokens.join('；') + '。';
    if (omitTd001 && sample.sampleId === 'td-001') body = 'Cache-Control: max-age=60 可缓存 60 秒，过期需重新验证。';
    const [min] = sample.constraints.lenRange ?? [1, 100000];
    const filler = '合成参考输出用于基准规则自检。';
    while ([...body].length < min) body += filler;
    return { text: body, latencyMs: 10, usage: { promptTokens: 10, evalTokens: 5 }, seedSupported: true };
  };
  const base = await runBenchmark({ dataset: datasetV1, config: cfg('cfg-a', 'm-base'), generate: gen(true), thresholds: { humanReviewMinCoverage: 1 } });
  const cand = await runBenchmark({ dataset: datasetV1, config: cfg('cfg-b', 'm-cand'), generate: gen(false), thresholds: { humanReviewMinCoverage: 1 } });
  // 规则层：候选修复了 td-001；但两侧人工复核未录入 → 门禁一律 inconclusive（pending_review），不得 pass
  assert.equal(base.report.gate.verdict, 'inconclusive');
  assert.equal(cand.report.gate.verdict, 'inconclusive');
  assert.equal(cand.report.gate.passed, false);
  assert.ok(cand.report.gate.inconclusive.some(i => i.metric === 'humanReviewCoverage' && i.reason.includes('pending_review')));
  assert.equal(cand.report.evaluators.human.status, 'not-run');
  assert.deepEqual(cand.report.gate.failures, []);

  const cmp = compareRuns({ baseline: { manifest: base.manifest, report: base.report, results: base.results }, candidates: [{ manifest: cand.manifest, report: cand.report, results: cand.results }], options: { compareId: 'cmp-human-pending' } });
  const c = cmp.candidates[0]!;
  assert.equal(c.gateVerdict, 'inconclusive');
  assert.equal(c.humanReviewPending, true);
  assert.equal(c.qualityVerdict, 'improved');
  assert.deepEqual(c.improvements.map(s => s.sampleId), ['td-001']);
  assert.equal(cmp.verdict, 'improved');
  const md = comparisonToMarkdown(cmp);
  assert.ok(md.includes('pending_review'));
  assert.ok(md.includes('人工评分未录齐'));
});
