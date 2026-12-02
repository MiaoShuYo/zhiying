import { NextResponse } from 'next/server';
import {
  MimoSettingsError,
  maskMimoSettings,
  normalizeBaseUrl,
  assertApiKey,
  readMimoSettings,
  writeMimoSettings,
} from '@/lib/mimo-tts';
import { requireConfirmation } from '@/lib/confirm';

export const runtime = 'nodejs';

/** 读取：只给掩码与配置状态，绝不返回明文 Key（页面/备份/日志都拿不到）。 */
export async function GET() {
  try {
    return NextResponse.json(maskMimoSettings(await readMimoSettings()));
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : '读取语音克隆设置失败' }, { status: 500 });
  }
}

/**
 * 保存：defaultProvider/baseUrl 全量提交；apiKey 语义——
 * 缺省字段 = 保持现有 Key 不变；null 或 '' = 清除；新值 = 替换。
 */
export async function PUT(request: Request) {
  let body: { defaultProvider?: unknown; baseUrl?: unknown; apiKey?: unknown };
  try { body = await request.json(); } catch { return NextResponse.json({ error: '请求内容不是有效 JSON' }, { status: 400 }); }
  try {
    const current = await readMimoSettings();
    const defaultProvider = body.defaultProvider === undefined ? current.defaultProvider : body.defaultProvider === 'mimo' ? 'mimo' : body.defaultProvider === 'local' ? 'local' : (() => { throw new MimoSettingsError('默认克隆方案只能是 local 或 mimo'); })();
    const baseUrl = body.baseUrl === undefined ? current.baseUrl : normalizeBaseUrl(body.baseUrl);
    // #368: changing the outbound destination redirects where the API key and
    // narration go — confirmed at the execution layer, bound to the exact new
    // address. apiKey itself never enters the bound parameters (only its hash
    // of purpose: destination + provider), so no secret material is involved.
    if (baseUrl !== current.baseUrl || defaultProvider !== current.defaultProvider) {
      const confirmation = requireConfirmation(request, 'settings.mimo_update', { baseUrl, defaultProvider }, {
        summary: '更改在线语音服务地址或默认方案（后续请求将把 Key 与旁白发送到该目标）',
        affected: [baseUrl],
      });
      if (!confirmation.ok) return confirmation.response;
    }
    let apiKey = current.apiKey;
    if (body.apiKey === null || body.apiKey === '') apiKey = '';
    else if (body.apiKey !== undefined) apiKey = assertApiKey(body.apiKey);
    if (defaultProvider === 'mimo' && !apiKey) throw new MimoSettingsError('选择在线方案前请先填写 MiMo API Key');
    const saved = await writeMimoSettings({ defaultProvider, baseUrl, apiKey, model: current.model });
    return NextResponse.json(maskMimoSettings(saved));
  } catch (error) {
    const status = error instanceof MimoSettingsError ? error.status : 500;
    return NextResponse.json({ error: error instanceof Error ? error.message : '保存语音克隆设置失败' }, { status });
  }
}
