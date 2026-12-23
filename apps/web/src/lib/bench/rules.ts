/**
 * #372 规则层评估器（确定性，评价者 kind='rule'）。
 * 负责：结构成功率（JSON 可解析+必需键 / 非空）、来源忠实性（mustInclude 命中）、
 * 遗漏（mustInclude 缺失）、禁用值（mustNotContain）、长度区间（含超长 overlong）。
 * 不调用任何模型；模型裁判 / 人工评分由各自评价者提供（P2）。
 */
import type { BenchSample, KnownErrorType } from './types';
import { extractCandidateExpressions, formulaHit } from './formula';

export type RuleViolationCode =
  | 'empty-output'
  | 'invalid-json'
  | 'missing-json-keys'
  | 'too-short'
  | 'overlong'
  | 'forbidden-value'
  | 'missing-point';

export type RuleViolation = { code: RuleViolationCode; detail: string };

export type RuleEvaluation = {
  outputLength: number;
  structurePass: boolean;
  jsonParsed: boolean | null;
  jsonMissingKeys: string[];
  mustIncludeTotal: number;
  mustIncludeHit: number;
  missing: string[];
  forbiddenFound: string[];
  sourceFidelity: number | null;
  omissionRate: number | null;
  tooLong: boolean;
  tooShort: boolean;
  violations: RuleViolation[];
};

function stripCodeFence(text: string): string {
  const trimmed = text.trim();
  if (!trimmed.startsWith('```')) return trimmed;
  const firstLineEnd = trimmed.indexOf('\n');
  if (firstLineEnd === -1) return trimmed.replace(/^```[a-zA-Z]*\s*/, '').replace(/```$/, '').trim();
  const body = trimmed.slice(firstLineEnd + 1);
  return body.replace(/```\s*$/, '').trim();
}

function charLength(text: string): number {
  return [...text].length;
}

/** 对单个候选输出做规则评估；纯函数，无副作用。 */
export function evaluateRules(sample: BenchSample, rawOutput: string): RuleEvaluation {
  const raw = typeof rawOutput === 'string' ? rawOutput : '';
  const violations: RuleViolation[] = [];
  const text = sample.constraints.format === 'json' ? stripCodeFence(raw) : raw.trim();
  const outputLength = charLength(text);

  // 结构
  let structurePass = false;
  let jsonParsed: boolean | null = null;
  let jsonMissingKeys: string[] = [];
  if (outputLength === 0) {
    violations.push({ code: 'empty-output', detail: '输出为空' });
  }
  if (sample.constraints.format === 'json') {
    jsonParsed = false;
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        jsonParsed = true;
        const keys = sample.constraints.jsonRequiredKeys ?? [];
        const record = parsed as Record<string, unknown>;
        jsonMissingKeys = keys.filter(key => !Object.prototype.hasOwnProperty.call(record, key));
        if (jsonMissingKeys.length === 0) structurePass = true;
        else violations.push({ code: 'missing-json-keys', detail: `缺少顶层键：${jsonMissingKeys.join(', ')}` });
      } else if (sample.constraints.jsonRequiredKeys && sample.constraints.jsonRequiredKeys.length > 0) {
        jsonMissingKeys = [...sample.constraints.jsonRequiredKeys];
        violations.push({ code: 'missing-json-keys', detail: '顶层不是 JSON 对象' });
      } else {
        // 合法 JSON 但非对象：有必需键时已按缺失处理；无要求时视为不是结构化对象 → 结构不通过
        violations.push({ code: 'invalid-json', detail: '期望 JSON 对象' });
      }
    } catch {
      jsonParsed = false;
      violations.push({ code: 'invalid-json', detail: 'JSON 解析失败' });
    }
  } else {
    structurePass = text.length > 0;
  }

  // 长度（按 Unicode 码点）
  let tooLong = false;
  let tooShort = false;
  if (sample.constraints.lenRange && outputLength > 0) {
    const [min, max] = sample.constraints.lenRange;
    tooShort = outputLength < min;
    tooLong = outputLength > max;
    if (tooShort) violations.push({ code: 'too-short', detail: `长度 ${outputLength} < 下限 ${min}` });
    if (tooLong) violations.push({ code: 'overlong', detail: `长度 ${outputLength} > 上限 ${max}` });
  }

  // 来源忠实性 / 遗漏
  // P3 规则校准：仅声明了 formulaVariables 的公式样本按「数值等价」判定（运算符变体/上标/隐式乘法/JSON key-value 等格式差异不再误判）；
  // 其它样本（含 td-004 的 443/TLS 金标、代码类、错误诱导非公式类）保持字面匹配，不受归一化影响。
  const mustIncludeTotal = sample.expected.mustInclude.length;
  const formulaVars = sample.expected.formulaVariables;
  const formulaMode = Array.isArray(formulaVars) && formulaVars.length > 0;
  const candidateExpressions = formulaMode ? extractCandidateExpressions(raw, formulaVars) : [];
  const mustIncludeHitTokens = formulaMode
    ? sample.expected.mustInclude.filter(token => formulaHit(token, candidateExpressions, formulaVars))
    : sample.expected.mustInclude.filter(token => raw.includes(token));
  const missing = sample.expected.mustInclude.filter(token => !mustIncludeHitTokens.includes(token));
  const mustIncludeHit = mustIncludeTotal - missing.length;
  for (const token of missing) violations.push({ code: 'missing-point', detail: `缺少金标内容：${token}` });
  const forbiddenList = sample.expected.mustNotContain ?? [];
  let forbiddenFound: string[];
  if (formulaMode) {
    // 公式样本：候选与禁用公式数值等价、且不正确（不等价于任一应得公式）→ 记为出现禁用错误值
    const correctHit = sample.expected.mustInclude.some(token => formulaHit(token, candidateExpressions, formulaVars));
    forbiddenFound = correctHit ? [] : forbiddenList.filter(token => formulaHit(token, candidateExpressions, formulaVars));
  } else {
    forbiddenFound = forbiddenList.filter(token => raw.includes(token));
  }
  for (const token of forbiddenFound) violations.push({ code: 'forbidden-value', detail: `出现禁用错误值：${token}` });

  return {
    outputLength,
    structurePass,
    jsonParsed,
    jsonMissingKeys,
    mustIncludeTotal,
    mustIncludeHit,
    missing,
    forbiddenFound,
    sourceFidelity: mustIncludeTotal > 0 ? mustIncludeHit / mustIncludeTotal : null,
    omissionRate: mustIncludeTotal > 0 ? missing.length / mustIncludeTotal : null,
    tooLong,
    tooShort,
    violations,
  };
}

/** 校准金标：该已知错误类型对应的违规是否被检出（用于报告解释；gate 以「任一违规」判定 badOutput 被识别）。 */
export function knownErrorDetectedByType(type: KnownErrorType, evaluation: RuleEvaluation): boolean {
  switch (type) {
    case 'invalid-json':
      return evaluation.violations.some(v => v.code === 'invalid-json');
    case 'overlong':
      return evaluation.violations.some(v => v.code === 'overlong');
    case 'omission':
      return evaluation.violations.some(v => v.code === 'missing-point');
    case 'wrong-number':
    case 'wrong-code':
    case 'wrong-formula':
      return evaluation.violations.some(v => v.code === 'forbidden-value' || v.code === 'missing-point');
    default:
      return false;
  }
}
