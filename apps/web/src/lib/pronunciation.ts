import { readFile, mkdir, writeFile, rename } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { PronunciationRuleSchema } from '@m2v/schema';

export const GlobalPronunciationSchema = z.array(PronunciationRuleSchema.refine(rule => rule.occurrence === undefined, '通用规则不能指定出现位置')).max(200);
const file = () => resolve(process.cwd(), '../..', 'data/settings/pronunciation.json');
export async function readPronunciationRules() {
  try { return GlobalPronunciationSchema.parse(JSON.parse(await readFile(file(), 'utf8'))); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
}
export class PronunciationValidationError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

/**
 * #316: the schema only checks pinyin syntax, so 行 → ma3 used to be saved. Every synthesis
 * request sends the global dictionary, and the Python service rejects such a reading, so one bad
 * global rule blocked speech generation in every project. The reading is checked against the
 * character's real readings by the same validator synthesis uses, before anything is persisted.
 */
export async function assertReadingsValid(rules: unknown[]) {
  if (!rules.length) return;
  const service = process.env.PYTHON_SERVICE_URL ?? 'http://127.0.0.1:8000';
  let response: Response;
  try {
    response = await fetch(`${service.replace(/\/$/, '')}/pronunciation/validate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ rules }), signal: AbortSignal.timeout(15_000) });
  } catch {
    throw new PronunciationValidationError('无法连接本地 Python 服务校验读音，规则未保存；请启动服务后重试', 503);
  }
  if (response.ok) return;
  const body = await response.json().catch(() => ({})) as { detail?: unknown };
  throw new PronunciationValidationError(typeof body.detail === 'string' ? body.detail : '读音校验未通过，规则未保存');
}

export async function writePronunciationRules(value: unknown) {
  const rules = GlobalPronunciationSchema.parse(value);
  await assertReadingsValid(rules);
  await mkdir(dirname(file()), { recursive: true });
  const temporary = `${file()}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(rules, null, 2), 'utf8');
  await rename(temporary, file());
  return rules;
}

// ─────────────────────────────────────────────────────────────────────────────
// #336: 自动读音纠正的 Web 侧契约（缓存键、替换映射、声调告警、有限重试）。
// Python 负责读音预测/同音替字/声调检测；这里只做纯函数适配，便于单测。
// ─────────────────────────────────────────────────────────────────────────────

/** 与 `services/python/app/pronunciation.py` 的 PRONUNCIATION_STRATEGY_VERSION 保持一致（#336 契约 v3）。 */
export const PRONUNCIATION_STRATEGY_VERSION = 3;
/** 音频缓存键版本；v2 → v3 会强制旧音频失效。 */
export const PRONUNCIATION_CACHE_VERSION = 3;
/** 声调结论只有达到该置信度才算「高风险 mismatch」，才触发一次兜底重合成。 */
export const HIGH_RISK_TONE_CONFIDENCE = 0.65;

export type WordTiming = { text: string; start: number; end: number };
export type ToneVerdict = 'ok' | 'mismatch' | 'unknown';
export type PronunciationReplacement = { index: number; original: string; replacement: string; reading: string };
export type PronunciationToneCheck = {
  /** 合成文本（而非旁白）里的字符下标；替换字与原字等长，所以下标同时适用于两者。 */
  index: number;
  char: string;
  expectedTone: number;
  observedTone?: number;
  confidence: number;
  verdict: ToneVerdict;
};

/** Python `/synthesize` 返回、`/align` 需要的合成元数据（旧服务缺字段时全部可缺省）。 */
export type PronunciationArtifacts = {
  synthesisText?: string;
  replacements: PronunciationReplacement[];
  readings?: string[];
  strategyVersion?: number;
  warnings: string[];
};

export type PronunciationCacheInput = {
  text: string;
  voiceId: string;
  referenceKey: string;
  speed: number;
  pause: number;
  scopes: unknown[];
  strategyVersion?: number;
  /** #468 引擎标签（如 'f5' / 'mimo:<model>'）：仅在线引擎写入 payload，本地键保持不变。 */
  engineTag?: string;
};

export class PronunciationMappingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PronunciationMappingError';
  }
}

function stableStringify(value: unknown): string {
  if (value === undefined || typeof value === 'function') return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(',')}}`;
}

function sha256Hex(value: unknown): string {
  return createHash('sha256').update(stableStringify(value)).digest('hex');
}

/** 递归收集规则里显式声明的拼音（规则作用域 → 读音列表），用于缓存键的 readingsHash。 */
export function explicitReadings(scopes: unknown[]): string[] {
  const readings: string[] = [];
  const visit = (value: unknown) => {
    if (Array.isArray(value)) { value.forEach(visit); return; }
    if (!value || typeof value !== 'object') return;
    const record = value as Record<string, unknown>;
    if (Array.isArray(record.pinyin)) for (const item of record.pinyin) if (typeof item === 'string') readings.push(item);
  };
  visit(scopes);
  return readings;
}

/**
 * 合成**前**可确定的缓存输入键：策略版本、旁白、音色/参考音、语速/停顿、纠音作用域与显式读音。
 * 实际 synthesisText/replacements 只能等 Python 返回后才知道，因此它们进入 `buildPronunciationAudioKey`
 * 的 artifact 部分；同一个 inputHash 才允许复用音频。
 */
export function buildPronunciationCacheInput(input: PronunciationCacheInput) {
  const strategyVersion = input.strategyVersion ?? PRONUNCIATION_STRATEGY_VERSION;
  const payload = {
    // #468: 仅在线引擎写入 engine 字段；本地 'f5'/缺省保持 payload 原样，既有音频缓存不失效。
    ...(input.engineTag && input.engineTag !== 'f5' ? { engine: input.engineTag } : {}),
    pronunciationVersion: PRONUNCIATION_CACHE_VERSION,
    strategyVersion,
    text: input.text,
    voiceId: input.voiceId,
    referenceKey: input.referenceKey,
    speed: input.speed,
    pause: input.pause,
    scopes: input.scopes,
    readingsHash: sha256Hex(explicitReadings(input.scopes)),
  };
  return { inputHash: sha256Hex(payload), payload };
}

/**
 * 落库的 audioKey 形如 `p3:<inputHash>:<artifactHash>`：前缀决定能否复用，artifact 段记录
 * 实际合成文本/替换表/读音/策略版本/fallback 标记。旧 v2 的纯 hex 键解析失败 → 必然重合成。
 */
export function buildPronunciationAudioKey(input: ReturnType<typeof buildPronunciationCacheInput>, meta: {
  synthesisText?: string;
  replacements?: PronunciationReplacement[];
  readings?: string[];
  strategyVersion?: number;
  fallback?: boolean;
}): string {
  const artifactHash = sha256Hex({
    synthesisText: meta.synthesisText ?? null,
    replacements: meta.replacements ?? null,
    readings: meta.readings ?? null,
    strategyVersion: meta.strategyVersion ?? input.payload.strategyVersion,
    fallback: meta.fallback ?? false,
  });
  return `p3:${input.inputHash}:${artifactHash}`;
}

export function parsePronunciationAudioKey(audioKey: string | undefined | null): { version: number; inputHash: string; artifactHash: string } | null {
  if (!audioKey) return null;
  const match = /^p(\d+):([0-9a-f]{64}):([0-9a-f]{64})$/.exec(audioKey);
  if (!match) return null;
  return { version: Number(match[1]), inputHash: match[2], artifactHash: match[3] };
}

export function isPronunciationCacheHit(audioKey: string | undefined | null, inputHash: string): boolean {
  const parsed = parsePronunciationAudioKey(audioKey);
  return parsed !== null && parsed.version === PRONUNCIATION_CACHE_VERSION && parsed.inputHash === inputHash;
}

/** 校验等长单字替换表；任一项非法就整体放弃（避免错位把替换字写进字幕）。 */
export function normalizeReplacements(value: unknown, warnings: string[] = []): PronunciationReplacement[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) { warnings.push('同音替字表格式无效，已忽略'); return []; }
  const result: PronunciationReplacement[] = [];
  for (const item of value) {
    const record = item as Record<string, unknown> | null;
    if (!record || typeof record !== 'object'
      || !Number.isInteger(record.index) || (record.index as number) < 0
      || typeof record.original !== 'string' || [...record.original].length !== 1
      || typeof record.replacement !== 'string' || [...record.replacement].length !== 1
      || typeof record.reading !== 'string' || !record.reading) {
      warnings.push('同音替字表包含非法项，已整表忽略以避免字幕错位');
      return [];
    }
    result.push({ index: record.index as number, original: record.original, replacement: record.replacement, reading: record.reading });
  }
  const indexes = new Set<number>();
  for (const item of result) {
    if (indexes.has(item.index)) { warnings.push('同音替字表存在重复位置，已整表忽略以避免字幕错位'); return []; }
    indexes.add(item.index);
  }
  return result;
}

/**
 * 旧 Python 服务缺少新字段时退回纯文本行为：synthesisText 缺省、replacements 为空、不产生告警。
 * 字段存在但与前文不一致时丢弃映射并记录 warning，不阻断合成。
 */
export function normalizeSynthesisArtifacts(raw: {
  narration: string;
  synthesisText?: unknown;
  replacements?: unknown;
  readings?: unknown;
  strategyVersion?: unknown;
}): PronunciationArtifacts {
  const warnings: string[] = [];
  let synthesisText = typeof raw.synthesisText === 'string' && raw.synthesisText.length ? raw.synthesisText : undefined;
  let replacements = normalizeReplacements(raw.replacements, warnings);
  if (synthesisText && synthesisText.length !== raw.narration.length) {
    warnings.push('Python 返回的合成文本长度与旁白不一致，已按原文对齐');
    synthesisText = undefined;
    replacements = [];
  }
  if (synthesisText && replacements.length) {
    try {
      if (restoreSynthesisText(synthesisText, replacements) !== raw.narration) throw new Error('mismatch');
    } catch {
      warnings.push('同音替字替换表无法还原旁白，已忽略替换映射');
      replacements = [];
    }
  }
  let readings: string[] | undefined;
  if (Array.isArray(raw.readings) && raw.readings.every(item => typeof item === 'string')) {
    const list = raw.readings as string[];
    if (synthesisText && list.length === synthesisText.length) readings = list;
    else if (list.length) warnings.push('Python 返回的读音列表长度与合成文本不一致，已忽略声调目标');
  }
  const strategyVersion = Number.isInteger(raw.strategyVersion) && (raw.strategyVersion as number) > 0 ? raw.strategyVersion as number : undefined;
  return { synthesisText, replacements, readings, strategyVersion, warnings };
}

/** 按等长位置把合成文本还原成原始旁白；替换表与文本不一致时抛错（调用方保留估算字幕）。 */
export function restoreSynthesisText(text: string, replacements: PronunciationReplacement[]): string {
  if (!replacements.length) return text;
  const characters = [...text];
  for (const replacement of replacements) {
    if (replacement.index >= characters.length) throw new PronunciationMappingError(`替换字位置 ${replacement.index} 超出合成文本范围`);
    if (characters[replacement.index] !== replacement.replacement && characters[replacement.index] !== replacement.original) {
      throw new PronunciationMappingError(`替换字位置 ${replacement.index} 与合成文本不一致`);
    }
    characters[replacement.index] = replacement.original;
  }
  return characters.join('');
}

/**
 * #336-4：把 `/align` 返回的逐词时间按等长位置映射回原字，时间不变。
 * 用单调游标匹配（重复字也不会跳位）；任一词无法定位就整体失败，宁可退回估算字幕也不写错字。
 */
export function mapWordTimingsToOriginal(
  words: WordTiming[],
  synthesisText: string,
  replacements: PronunciationReplacement[],
  originalText?: string,
): WordTiming[] {
  const restored = restoreSynthesisText(synthesisText, replacements);
  if (originalText !== undefined && restored !== originalText) {
    throw new PronunciationMappingError('同音替字无法等长还原旁白，已放弃逐词字幕');
  }
  const mapped: WordTiming[] = [];
  let cursor = 0;
  for (const word of words) {
    if (!word.text) { mapped.push({ ...word }); continue; }
    const position = synthesisText.indexOf(word.text, cursor);
    if (position < 0) throw new PronunciationMappingError(`对齐结果「${word.text}」无法在合成文本中定位，已放弃逐词字幕`);
    mapped.push({ ...word, text: restored.slice(position, position + word.text.length) });
    cursor = position + word.text.length;
  }
  return mapped;
}

/**
 * `/align` 的 tone_readings：优先用 Python 返回的完整字符级读音；否则用替换表在对应位置回填
 * （空串代表未知）。没有任何已知目标读音时返回 undefined，不触发声调检测。
 */
export function toneReadingsFor(
  synthesisText: string | undefined,
  replacements: PronunciationReplacement[],
  readings?: string[],
): string[] | undefined {
  if (!synthesisText) return undefined;
  if (readings && readings.length === synthesisText.length) return readings;
  const targets = Array.from({ length: synthesisText.length }, () => '');
  for (const replacement of replacements) if (replacement.index < targets.length) targets[replacement.index] = replacement.reading;
  return targets.some(item => item) ? targets : undefined;
}

export function normalizeToneChecks(value: unknown): PronunciationToneCheck[] {
  if (!Array.isArray(value)) return [];
  const checks: PronunciationToneCheck[] = [];
  for (const item of value) {
    const record = item as Record<string, unknown> | null;
    if (!record || typeof record !== 'object') continue;
    const verdict = record.verdict;
    if (verdict !== 'ok' && verdict !== 'mismatch' && verdict !== 'unknown') continue;
    if (!Number.isInteger(record.index) || typeof record.char !== 'string' || !Number.isInteger(record.expectedTone) || typeof record.confidence !== 'number') continue;
    checks.push({
      index: record.index as number,
      char: record.char,
      expectedTone: record.expectedTone as number,
      ...(Number.isInteger(record.observedTone) ? { observedTone: record.observedTone as number } : {}),
      confidence: record.confidence,
      verdict,
    });
  }
  return checks;
}

export function hasHighRiskMismatch(checks: PronunciationToneCheck[], threshold = HIGH_RISK_TONE_CONFIDENCE): boolean {
  return checks.some(check => check.verdict === 'mismatch' && check.confidence >= threshold);
}

/** 是否应触发一次 fallback=1 重合成：仅高风险 mismatch 且本场景本次生成尚未重试。 */
export function shouldRetryWithFallback(checks: PronunciationToneCheck[], fallbackAttempted: boolean, threshold = HIGH_RISK_TONE_CONFIDENCE): boolean {
  return !fallbackAttempted && hasHighRiskMismatch(checks, threshold);
}

/** 未确认/判错的声调 → 可展示的中文告警（不虚报成功，unknown 也如实记录）。 */
export function toneWarningMessages(checks: PronunciationToneCheck[]): string[] {
  return checks.filter(check => check.verdict !== 'ok').map(check => check.verdict === 'mismatch'
    ? `「${check.char}」读音可能未纠正：期望第 ${check.expectedTone} 声，检测到第 ${check.observedTone ?? '未知'} 声（置信度 ${check.confidence.toFixed(2)}）`
    : `「${check.char}」读音未能可靠确认（置信度 ${check.confidence.toFixed(2)}）`);
}

/** 合并告警并去重（保持首次出现顺序），空值忽略。 */
export function mergePronunciationWarnings(...groups: (string[] | undefined)[]): string[] {
  const merged: string[] = [];
  const seen = new Set<string>();
  for (const group of groups) {
    for (const message of group ?? []) {
      const text = message.trim();
      if (!text || seen.has(text)) continue;
      seen.add(text);
      merged.push(text);
    }
  }
  return merged;
}
