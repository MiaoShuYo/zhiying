/**
 * #468 MiMo 在线 TTS 的设置存储与校验（服务端唯一读写点）。
 * API Key 只落 `data/settings/mimo-tts.json`，任何对外响应只给掩码，绝不回显明文。
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

export const MIMO_TTS_MODEL = 'mimo-v2.5-tts-voiceclone';
export const MIMO_DEFAULT_BASE_URL = 'https://api.xiaomimimo.com/v1';

export type MimoProvider = 'local' | 'mimo';
export type MimoSettings = {
  /** 默认克隆方案；未配置过的用户固定 local，沿用本地 F5-TTS。 */
  defaultProvider: MimoProvider;
  baseUrl: string;
  apiKey: string;
  model: string;
  updatedAt?: string;
};

export class MimoSettingsError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

export const settingsPath = () => resolve(process.cwd(), '../..', 'data', 'settings', 'mimo-tts.json');

/** 归一化服务地址：必须是 http(s)，去掉尾部斜杠，保证后续拼 `/chat/completions` 不双斜杠。 */
export function normalizeBaseUrl(value: unknown): string {
  const raw = String(value ?? '').trim();
  if (!raw) throw new MimoSettingsError('请填写 MiMo 服务地址');
  let url: URL;
  try { url = new URL(raw); } catch { throw new MimoSettingsError('MiMo 服务地址格式无效，需为 http(s) 完整地址'); }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new MimoSettingsError('MiMo 服务地址仅支持 http/https');
  if (url.username || url.password) throw new MimoSettingsError('服务地址不能内嵌账号密码');
  return url.toString().replace(/\/+$/, '');
}

export function assertApiKey(value: unknown): string {
  const key = String(value ?? '').trim();
  if (!key) throw new MimoSettingsError('请填写 MiMo API Key');
  if (/\s/.test(key)) throw new MimoSettingsError('API Key 不能包含空格');
  if (key.length < 8 || key.length > 512) throw new MimoSettingsError('API Key 长度无效');
  return key;
}

/** 掩码展示：只留末 4 位；不足 4 位全部打码。 */
export function maskApiKey(key: string): string {
  if (!key) return '';
  return key.length <= 4 ? '••••' : `••••${key.slice(-4)}`;
}

export function readMimoSettings(): Promise<MimoSettings> {
  return readFile(settingsPath(), 'utf8').then(
    raw => {
      const parsed = JSON.parse(raw) as Partial<MimoSettings>;
      return {
        defaultProvider: parsed.defaultProvider === 'mimo' ? 'mimo' : 'local',
        baseUrl: typeof parsed.baseUrl === 'string' && parsed.baseUrl ? parsed.baseUrl : MIMO_DEFAULT_BASE_URL,
        apiKey: typeof parsed.apiKey === 'string' ? parsed.apiKey : '',
        model: typeof parsed.model === 'string' && parsed.model ? parsed.model : MIMO_TTS_MODEL,
        ...(parsed.updatedAt ? { updatedAt: parsed.updatedAt } : {}),
      };
    },
    () => ({ defaultProvider: 'local' as const, baseUrl: MIMO_DEFAULT_BASE_URL, apiKey: '', model: MIMO_TTS_MODEL }),
  );
}

/** 原子写入（tmp+rename），失败抛给调用方。 */
export async function writeMimoSettings(value: MimoSettings): Promise<MimoSettings> {
  const file = settingsPath();
  await mkdir(resolve(file, '..'), { recursive: true });
  const saved = { ...value, updatedAt: new Date().toISOString() };
  await writeFile(`${file}.tmp`, JSON.stringify(saved, null, 2), 'utf8');
  await rename(`${file}.tmp`, file);
  return saved;
}

/** 对外安全视图：configured 表示 Key 已配置；key 只给掩码。 */
export function maskMimoSettings(settings: MimoSettings) {
  return {
    defaultProvider: settings.defaultProvider,
    baseUrl: settings.baseUrl,
    model: settings.model,
    configured: Boolean(settings.apiKey),
    apiKeyMask: maskApiKey(settings.apiKey),
  };
}

export type SynthesisEngine = { provider: 'f5' } | { provider: 'mimo'; baseUrl: string; apiKey: string; model: string };

/**
 * 任务开始时固定本轮引擎（#468「任务启动时固定本轮使用的方案和模型」）。
 * 选了在线但缺地址/Key → 明确报缺项，不静默降级（用户自己决定改回本地）。
 */
export async function resolveSynthesisEngine(): Promise<SynthesisEngine> {
  const settings = await readMimoSettings();
  if (settings.defaultProvider !== 'mimo') return { provider: 'f5' };
  const missing: string[] = [];
  try { normalizeBaseUrl(settings.baseUrl); } catch { missing.push('MiMo 服务地址'); }
  if (!settings.apiKey) missing.push('MiMo API Key');
  if (missing.length) throw new MimoSettingsError(`已选择在线克隆方案，但缺少${missing.join('、')}；请到 设置 → 通用设置 → 语音克隆 补全，或改回本地 F5-TTS`);
  return { provider: 'mimo', baseUrl: normalizeBaseUrl(settings.baseUrl), apiKey: settings.apiKey, model: settings.model };
}

/** 缓存键里的引擎标签：本地保持 'f5'（既有音频键不变），在线带模型名区分。 */
export function engineCacheTag(engine: SynthesisEngine): string {
  return engine.provider === 'mimo' ? `mimo:${engine.model}` : 'f5';
}
