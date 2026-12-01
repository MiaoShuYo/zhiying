import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { assertApiKey, engineCacheTag, maskApiKey, maskMimoSettings, MIMO_DEFAULT_BASE_URL, MIMO_TTS_MODEL, MimoSettingsError, normalizeBaseUrl } from '../src/lib/mimo-tts';
import { buildPronunciationCacheInput, isPronunciationCacheHit, buildPronunciationAudioKey } from '../src/lib/pronunciation';

const base = { text: '旁白内容', voiceId: 'global-default', referenceKey: 'ref', speed: 1, pause: 0.12, scopes: [] as unknown[] };

test('#468 服务地址归一化：尾斜杠去除、官方地址原样、非法/内嵌凭据拒绝', () => {
  assert.equal(normalizeBaseUrl('https://api.xiaomimimo.com/v1'), 'https://api.xiaomimimo.com/v1');
  assert.equal(normalizeBaseUrl('https://api.xiaomimimo.com/v1/'), 'https://api.xiaomimimo.com/v1', '尾斜杠归一化');
  assert.equal(normalizeBaseUrl('https://api.xiaomimimo.com/v1///'), 'https://api.xiaomimimo.com/v1');
  assert.equal(MIMO_DEFAULT_BASE_URL, 'https://api.xiaomimimo.com/v1');
  assert.throws(() => normalizeBaseUrl(''), MimoSettingsError);
  assert.throws(() => normalizeBaseUrl('not a url'), MimoSettingsError);
  assert.throws(() => normalizeBaseUrl('ftp://api.example.com'), MimoSettingsError, '仅 http/https');
  assert.throws(() => normalizeBaseUrl('https://user:pass@api.example.com/v1'), MimoSettingsError, '地址不能内嵌凭据');
});

test('#468 API Key 校验与掩码：掩码绝不含明文', () => {
  assert.equal(assertApiKey('sk-abcdef123456'), 'sk-abcdef123456');
  assert.throws(() => assertApiKey(''), MimoSettingsError, '空 Key 拒绝');
  assert.throws(() => assertApiKey('short'), MimoSettingsError, '过短拒绝');
  assert.throws(() => assertApiKey('sk-abc defghij'), MimoSettingsError, '空格拒绝');
  assert.throws(() => assertApiKey(undefined), MimoSettingsError);

  const key = 'sk-secret-9876';
  const masked = maskApiKey(key);
  assert.ok(masked.endsWith('9876'));
  assert.ok(!masked.includes('secret'), '掩码不得包含明文片段');
  assert.equal(maskApiKey('1234'), '••••', '不足 4 位全打码');
  assert.equal(maskApiKey('123'), '••••');
  assert.equal(maskApiKey(''), '');
  const view = maskMimoSettings({ defaultProvider: 'mimo', baseUrl: MIMO_DEFAULT_BASE_URL, apiKey: key, model: MIMO_TTS_MODEL });
  assert.equal(view.configured, true);
  assert.equal(view.apiKeyMask, masked);
  assert.ok(!JSON.stringify(view).includes('secret'), '对外视图序列化不含明文');
  assert.equal(maskMimoSettings({ defaultProvider: 'local', baseUrl: MIMO_DEFAULT_BASE_URL, apiKey: '', model: MIMO_TTS_MODEL }).configured, false);
});

test('#468 引擎标签：本地保持既有缓存键不变，在线与不同模型各自区分', () => {
  const localTag = engineCacheTag({ provider: 'f5' });
  assert.equal(localTag, 'f5');
  const mimoTag = engineCacheTag({ provider: 'mimo', baseUrl: 'https://api.xiaomimimo.com/v1', apiKey: 'k', model: MIMO_TTS_MODEL });
  assert.equal(mimoTag, `mimo:${MIMO_TTS_MODEL}`);

  // 本地：engineTag 缺省或 'f5' 的 payload 一致，且与不传时的既有键完全相同（老音频不失效）。
  const legacy = buildPronunciationCacheInput(base);
  const localF5 = buildPronunciationCacheInput({ ...base, engineTag: 'f5' });
  const noTag = buildPronunciationCacheInput({ ...base, engineTag: undefined });
  assert.equal(localF5.inputHash, legacy.inputHash, "engineTag='f5' 不得改变既有键");
  assert.equal(noTag.inputHash, legacy.inputHash, '缺省 engineTag 不得改变既有键');
  assert.equal(isPronunciationCacheHit(buildPronunciationAudioKey(legacy, { synthesisText: base.text }), legacy.inputHash), true);

  // 在线：与本地键不同；不同模型之间也不同。
  const mimo = buildPronunciationCacheInput({ ...base, engineTag: mimoTag });
  const otherModel = buildPronunciationCacheInput({ ...base, engineTag: 'mimo:other-model' });
  assert.notEqual(mimo.inputHash, legacy.inputHash, '在线合成不得复用本地缓存');
  assert.notEqual(mimo.inputHash, otherModel.inputHash, '不同在线模型各自区分');
  const mimoKey = buildPronunciationAudioKey(mimo, { synthesisText: base.text });
  assert.equal(isPronunciationCacheHit(mimoKey, legacy.inputHash), false, '本地键对在线合成不命中');
  assert.equal(isPronunciationCacheHit(mimoKey, mimo.inputHash), true);
});

test('#468 连接测试鉴权头必须是 api-key（Bearer 在真实 Key 下会误报 401）', async () => {
  const source = await readFile(resolve(process.cwd(), 'apps/web/src/app/api/settings/mimo-tts/test/route.ts'), 'utf8');
  assert.match(source, /'api-key':\s*settings\.apiKey/, '连接测试须用官方 api-key 头');
  assert.ok(!/authorization/i.test(source), '不得回退为 Authorization/Bearer 头');
});
