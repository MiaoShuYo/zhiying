/**
 * #372 数据集工具：规范化哈希、覆盖矩阵、脱敏扫描、结构校验。纯函数，零 IO。
 */
import { createHash } from 'node:crypto';
import type { BenchCategory, BenchDataset, BenchSample, KnownErrorType } from './types';
import { BENCH_CATEGORIES, KNOWN_ERROR_TYPES } from './types';

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(item => canonicalJson(item)).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .filter(key => record[key] !== undefined)
      .sort()
      .map(key => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** 整集内容哈希（不含 datasetVersion 之外的可变描述？含全部样本与版本号，规范化 JSON 计算）。 */
export function datasetHash(dataset: BenchDataset): string {
  return `sha256:${sha256Hex(canonicalJson({ version: dataset.datasetVersion, samples: dataset.samples }))}`;
}

export function sampleHash(sample: BenchSample): string {
  return `sha256:${sha256Hex(canonicalJson(sample))}`;
}

export function categoryCoverage(dataset: BenchDataset): Record<BenchCategory, number> {
  const coverage = Object.fromEntries(BENCH_CATEGORIES.map(category => [category, 0])) as Record<BenchCategory, number>;
  for (const sample of dataset.samples) coverage[sample.category] += 1;
  return coverage;
}

export function errorTypeCoverage(dataset: BenchDataset): Record<KnownErrorType, number> {
  const coverage = Object.fromEntries(KNOWN_ERROR_TYPES.map(type => [type, 0])) as Record<KnownErrorType, number>;
  for (const sample of dataset.samples) if (sample.knownError) coverage[sample.knownError.type] += 1;
  return coverage;
}

export type DatasetIssue = { sampleId: string; problem: string };

/** 结构校验：id 唯一、类别合法、金标非空、校准样本必带 bad/good 且类型合法。 */
export function validateDataset(dataset: BenchDataset): DatasetIssue[] {
  const issues: DatasetIssue[] = [];
  if (!/^\d+\.\d+\.\d+$/.test(dataset.datasetVersion)) {
    issues.push({ sampleId: '(dataset)', problem: 'datasetVersion 必须是 x.y.z' });
  }
  if (!Array.isArray(dataset.samples) || dataset.samples.length === 0) {
    issues.push({ sampleId: '(dataset)', problem: 'samples 不能为空' });
    return issues;
  }
  const seen = new Set<string>();
  for (const sample of dataset.samples) {
    const where = sample.sampleId || '(empty-id)';
    if (!sample.sampleId) issues.push({ sampleId: where, problem: '缺少 sampleId' });
    if (seen.has(sample.sampleId)) issues.push({ sampleId: where, problem: 'sampleId 重复' });
    seen.add(sample.sampleId);
    if (!BENCH_CATEGORIES.includes(sample.category)) issues.push({ sampleId: where, problem: `未知 category：${String(sample.category)}` });
    if (!sample.input || !sample.input.trim()) issues.push({ sampleId: where, problem: 'input 为空' });
    if (!sample.expected || !Array.isArray(sample.expected.mustInclude) || sample.expected.mustInclude.length === 0) {
      issues.push({ sampleId: where, problem: 'expected.mustInclude 不能为空' });
    }
    if (sample.constraints?.format !== 'json' && sample.constraints?.format !== 'plain') {
      issues.push({ sampleId: where, problem: 'constraints.format 只能是 json|plain' });
    }
    if (sample.constraints?.format === 'json' && !(sample.constraints.jsonRequiredKeys && sample.constraints.jsonRequiredKeys.length)) {
      issues.push({ sampleId: where, problem: 'json 格式样本必须给 jsonRequiredKeys' });
    }
    if (sample.constraints?.lenRange) {
      const [min, max] = sample.constraints.lenRange;
      if (!(min > 0 && max >= min)) issues.push({ sampleId: where, problem: 'lenRange 非法' });
    }
    if (sample.category === 'error-induction') {
      if (!sample.knownError) issues.push({ sampleId: where, problem: 'error-induction 样本必须带 knownError 金标' });
      else {
        if (!KNOWN_ERROR_TYPES.includes(sample.knownError.type)) issues.push({ sampleId: where, problem: `未知 knownError.type：${String(sample.knownError.type)}` });
        if (typeof sample.knownError.badOutput !== 'string' || !sample.knownError.badOutput) issues.push({ sampleId: where, problem: 'knownError.badOutput 为空' });
        if (typeof sample.knownError.goodOutput !== 'string' || !sample.knownError.goodOutput) issues.push({ sampleId: where, problem: 'knownError.goodOutput 为空' });
      }
    }
  }
  return issues;
}

const SENSITIVE_PATTERNS: Array<{ name: string; pattern: RegExp }> = [
  { name: 'email', pattern: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/ },
  { name: 'phone-cn', pattern: /(?<!\d)1[3-9]\d{9}(?!\d)/ },
  { name: 'api-key-prefix', pattern: /\b(?:sk-[A-Za-z0-9]{8,}|ak-[A-Za-z0-9]{8,}|ghp_[A-Za-z0-9]{8,})\b/ },
  { name: 'secret-assignment', pattern: /\b(?:api[_-]?key|secret|password|passwd|authorization|bearer)\s*[:=]\s*["']?[A-Za-z0-9._-]{6,}/i },
  { name: 'private-key-block', pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
];

/** 脱敏扫描：返回命中的样本与规则名（不返回命中原文，避免把敏感值写进报告/日志）。 */
export function scanDatasetSensitive(dataset: BenchDataset, extraForbidden: string[] = []): Array<{ sampleId: string; rule: string }> {
  const hits: Array<{ sampleId: string; rule: string }> = [];
  const textFields = (sample: BenchSample): string[] => [
    sample.input,
    sample.title,
    sample.expected.mustInclude.join('\n'),
    (sample.expected.mustNotContain ?? []).join('\n'),
    sample.knownError?.badOutput ?? '',
    sample.knownError?.goodOutput ?? '',
  ];
  for (const sample of dataset.samples) {
    const blob = textFields(sample).join('\n');
    for (const { name, pattern } of SENSITIVE_PATTERNS) {
      if (pattern.test(blob)) hits.push({ sampleId: sample.sampleId, rule: name });
    }
    for (const forbidden of extraForbidden) {
      if (forbidden && blob.includes(forbidden)) hits.push({ sampleId: sample.sampleId, rule: 'forbidden-real-id' });
    }
  }
  return hits;
}
