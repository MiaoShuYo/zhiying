import test from 'node:test';
import assert from 'node:assert/strict';
import {
  HIGH_RISK_TONE_CONFIDENCE,
  PRONUNCIATION_CACHE_VERSION,
  PRONUNCIATION_STRATEGY_VERSION,
  PronunciationMappingError,
  buildPronunciationAudioKey,
  buildPronunciationCacheInput,
  explicitReadings,
  hasHighRiskMismatch,
  isPronunciationCacheHit,
  mapWordTimingsToOriginal,
  mergePronunciationWarnings,
  normalizeReplacements,
  normalizeSynthesisArtifacts,
  normalizeToneChecks,
  parsePronunciationAudioKey,
  restoreSynthesisText,
  shouldRetryWithFallback,
  toneReadingsFor,
  toneWarningMessages,
  type PronunciationReplacement,
  type PronunciationToneCheck,
} from '../src/lib/pronunciation';

const baseInput = {
  text: '银行附近有一行长。',
  voiceId: 'my-voice',
  referenceKey: 'ref-hash',
  speed: 1,
  pause: 0.12,
  scopes: [[], [], []],
};
const replacement = (index: number, original: string, replacementText: string, reading: string): PronunciationReplacement => ({ index, original, replacement: replacementText, reading });

test('#336-5 v3 缓存输入键：策略版本/旁白/读音/语速变化都会改变 inputHash', () => {
  const base = buildPronunciationCacheInput(baseInput);
  assert.equal(base.payload.pronunciationVersion, PRONUNCIATION_CACHE_VERSION);
  assert.equal(base.payload.strategyVersion, PRONUNCIATION_STRATEGY_VERSION);
  assert.equal(buildPronunciationCacheInput({ ...baseInput }).inputHash, base.inputHash);

  assert.notEqual(buildPronunciationCacheInput({ ...baseInput, text: '银行附近有一家银行。' }).inputHash, base.inputHash);
  assert.notEqual(buildPronunciationCacheInput({ ...baseInput, speed: 1.1 }).inputHash, base.inputHash);
  assert.notEqual(buildPronunciationCacheInput({ ...baseInput, strategyVersion: PRONUNCIATION_STRATEGY_VERSION + 1 }).inputHash, base.inputHash);
  const withReading = buildPronunciationCacheInput({ ...baseInput, scopes: [[{ text: '银行', pinyin: ['yin2', 'hang2'] }], [], []] });
  assert.notEqual(withReading.inputHash, base.inputHash, '显式纠音读音应进入缓存键');
  assert.deepEqual(explicitReadings([[{ text: '银行', pinyin: ['yin2', 'hang2'] }], []]), ['yin2', 'hang2']);
});

test('#336-5 v3 缓存键：实际合成文本/替换表/读音/fallback 变化都会改变 audioKey 且旧键不复用', () => {
  const input = buildPronunciationCacheInput(baseInput);
  const plain = buildPronunciationAudioKey(input, { synthesisText: baseInput.text, replacements: [] });
  const replaced = buildPronunciationAudioKey(input, { synthesisText: '银航附近有一行长。', replacements: [replacement(1, '行', '航', 'hang2')] });
  const fallback = buildPronunciationAudioKey(input, { synthesisText: '银航附近有一行长。', replacements: [replacement(1, '行', '航', 'hang2')], fallback: true });
  assert.notEqual(plain, replaced);
  assert.notEqual(replaced, fallback);
  assert.equal(plain, buildPronunciationAudioKey(buildPronunciationCacheInput(baseInput), { synthesisText: baseInput.text, replacements: [] }));

  const parsed = parsePronunciationAudioKey(plain);
  assert.deepEqual(parsed && { version: parsed.version, inputHash: parsed.inputHash }, { version: PRONUNCIATION_CACHE_VERSION, inputHash: input.inputHash });
  assert.ok(parsed && /^[0-9a-f]{64}$/.test(parsed.artifactHash));
  assert.equal(isPronunciationCacheHit(plain, input.inputHash), true);
  assert.equal(isPronunciationCacheHit(plain, buildPronunciationCacheInput({ ...baseInput, text: '另一句。' }).inputHash), false, '输入变化后旧 audioKey 不复用');
  assert.equal(isPronunciationCacheHit('a'.repeat(64), input.inputHash), false, 'v2 纯 hex 键不再命中');
  assert.equal(isPronunciationCacheHit(undefined, input.inputHash), false);
});

test('#336-3/#336-5 旧 Python 服务兼容：缺字段回到纯文本行为，非法字段只警告不崩', () => {
  const old = normalizeSynthesisArtifacts({ narration: '银行附近' });
  assert.equal(old.synthesisText, undefined);
  assert.deepEqual(old.replacements, []);
  assert.deepEqual(old.warnings, []);

  const badLength = normalizeSynthesisArtifacts({ narration: '银行', synthesisText: '银行附近' });
  assert.equal(badLength.synthesisText, undefined, '长度不一致时按原文对齐');
  assert.match(badLength.warnings.join('；'), /长度/);

  const invalidTable = normalizeSynthesisArtifacts({
    narration: '银行',
    synthesisText: '银航',
    replacements: [{ index: 1, original: '行', replacement: '航', reading: 'hang2' }, { index: 1, original: '行', replacement: '杭', reading: 'hang2' }],
  });
  assert.deepEqual(invalidTable.replacements, [], '重复位置整表忽略，避免错位');
  assert.match(invalidTable.warnings.join('；'), /重复位置/);

  const mismatched = normalizeSynthesisArtifacts({
    narration: '银行',
    synthesisText: '银航',
    replacements: [{ index: 0, original: '行', replacement: '航', reading: 'hang2' }],
  });
  assert.deepEqual(mismatched.replacements, []);
  assert.match(mismatched.warnings.join('；'), /无法还原/);

  const withReadings = normalizeSynthesisArtifacts({
    narration: '银行',
    synthesisText: '银航',
    replacements: [replacement(1, '行', '航', 'hang2')],
    readings: ['yin2', 'hang2'],
    strategyVersion: 3,
  });
  assert.deepEqual(withReadings.replacements, [replacement(1, '行', '航', 'hang2')]);
  assert.deepEqual(withReadings.readings, ['yin2', 'hang2']);
  assert.equal(withReadings.strategyVersion, PRONUNCIATION_STRATEGY_VERSION);

  assert.deepEqual(normalizeReplacements({ not: 'array' }, []), []);
});

test('#336-4 字幕映射：句中/边界/重复字都回到原字，时间保持不变', () => {
  const middle = mapWordTimingsToOriginal(
    [{ text: '银', start: 0, end: 0.2 }, { text: '航', start: 0.2, end: 0.4 }, { text: '附近', start: 0.4, end: 0.9 }],
    '银航附近',
    [replacement(1, '行', '航', 'hang2')],
    '银行附近',
  );
  assert.deepEqual(middle.map(word => word.text), ['银', '行', '附近']);
  assert.deepEqual(middle.map(word => [word.start, word.end]), [[0, 0.2], [0.2, 0.4], [0.4, 0.9]], '时间轴不变');

  const boundary = mapWordTimingsToOriginal(
    [{ text: '掌', start: 0, end: 0.3 }, { text: '大', start: 0.3, end: 0.6 }],
    '掌大',
    [replacement(0, '长', '掌', 'zhang3')],
    '长大',
  );
  assert.deepEqual(boundary.map(word => word.text), ['长', '大']);

  const repeated = mapWordTimingsToOriginal(
    [{ text: '很', start: 0, end: 0.2 }, { text: '长', start: 0.2, end: 0.4 }, { text: '掌', start: 0.4, end: 0.6 }],
    '很长掌',
    [replacement(2, '长', '掌', 'zhang3')],
    '很长长',
  );
  assert.deepEqual(repeated.map(word => word.text), ['很', '长', '长'], '重复字按下标映射，不跳位');

  const insideWord = mapWordTimingsToOriginal(
    [{ text: '银航', start: 0, end: 0.5 }],
    '银航',
    [replacement(1, '行', '航', 'hang2')],
    '银行',
  );
  assert.equal(insideWord[0].text, '银行');
});

test('#336-4 映射失败宁可放弃逐词字幕，也不把替换字写进字幕', () => {
  assert.throws(() => restoreSynthesisText('银航', [replacement(0, '行', '航', 'hang2')]), PronunciationMappingError);
  assert.throws(
    () => mapWordTimingsToOriginal([{ text: '银河', start: 0, end: 0.5 }], '银航', [replacement(1, '行', '航', 'hang2')], '银行'),
    /无法在合成文本中定位/,
  );
  assert.throws(
    () => mapWordTimingsToOriginal([{ text: '银航', start: 0, end: 0.5 }], '银航', [replacement(1, '行', '航', 'hang2')], '别的旁白'),
    /无法等长还原/,
  );
});

test('#336-4 tone_readings：优先完整读音，否则用替换表回填目标拼音', () => {
  assert.deepEqual(toneReadingsFor('银航附近', [replacement(1, '行', '航', 'hang2')]), ['', 'hang2', '', '']);
  assert.deepEqual(toneReadingsFor('银航', [replacement(1, '行', '航', 'hang2')], ['yin2', 'hang2']), ['yin2', 'hang2']);
  assert.equal(toneReadingsFor(undefined, [replacement(1, '行', '航', 'hang2')]), undefined);
  assert.equal(toneReadingsFor('银行', []), undefined, '没有目标读音就不触发声调检测');
  assert.deepEqual(toneReadingsFor('银航', [replacement(1, '行', '航', 'hang2')], ['yin2']), ['', 'hang2'], '长度不对的完整读音不当真，退回替换表目标');
});

test('#336-6/#336-7 声调结论：低置信度算 unknown，仅高风险 mismatch 触发一次兜底', () => {
  const checks: PronunciationToneCheck[] = normalizeToneChecks([
    { index: 1, char: '行', expectedTone: 2, observedTone: 2, confidence: 0.9, verdict: 'ok' },
    { index: 2, char: '长', expectedTone: 3, observedTone: 2, confidence: 0.4, verdict: 'unknown' },
    { index: 3, char: '重', expectedTone: 2, observedTone: 4, confidence: 0.8, verdict: 'mismatch' },
    { index: 4, char: '坏', expectedTone: 9, confidence: 'x', verdict: 'bogus' },
  ]);
  assert.equal(checks.length, 3, '非法结论被过滤');
  assert.equal(hasHighRiskMismatch(checks), true);
  assert.equal(shouldRetryWithFallback(checks, false), true);
  assert.equal(shouldRetryWithFallback(checks, true), false, '每个场景最多兜底一次');
  assert.equal(hasHighRiskMismatch(checks, 0.85), false, '阈值以上才算高风险');
  assert.ok(HIGH_RISK_TONE_CONFIDENCE >= 0.65);

  const messages = toneWarningMessages(checks);
  assert.equal(messages.length, 2, 'mismatch 与 unknown 都要记录，ok 不产生告警');
  assert.match(messages.join('；'), /「重」读音可能未纠正/);
  assert.match(messages.join('；'), /「长」读音未能可靠确认/);
  assert.equal(toneWarningMessages([]).length, 0);
});

test('告警合并去重且保持顺序，不污染原文', () => {
  assert.deepEqual(
    mergePronunciationWarnings(['A', 'B'], ['B', 'C'], undefined, [' ', 'D']),
    ['A', 'B', 'C', 'D'],
  );
});
