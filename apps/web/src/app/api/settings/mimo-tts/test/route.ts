import { NextResponse } from 'next/server';
import { MIMO_TTS_MODEL, normalizeBaseUrl, readMimoSettings } from '@/lib/mimo-tts';
import { requireConfirmation } from '@/lib/confirm';

export const runtime = 'nodejs';

type TestBody = { ok: boolean; type: 'ok' | 'network' | 'address' | 'credential' | 'permission' | 'rate_limit' | 'server' | 'config'; message: string; models?: string[]; modelAvailable?: boolean };

/**
 * 测试连接：只 GET `{base}/models` 检查可达性/鉴权/模型信息。
 * 不发送项目旁白、不发送参考录音、不回显 Key。
 */
export async function POST(request: Request) {
  let settings;
  try { settings = await readMimoSettings(); } catch { return NextResponse.json({ ok: false, type: 'config', message: '读取语音克隆设置失败' } satisfies TestBody, { status: 500 }); }
  let baseUrl: string;
  try { baseUrl = normalizeBaseUrl(settings.baseUrl); } catch (error) {
    return NextResponse.json({ ok: false, type: 'address', message: error instanceof Error ? error.message : '服务地址无效' } satisfies TestBody);
  }
  if (!settings.apiKey) return NextResponse.json({ ok: false, type: 'credential', message: '尚未配置 MiMo API Key' } satisfies TestBody);
  const confirmation = requireConfirmation(request, 'settings.mimo_test', { baseUrl }, {
    summary: '向以下地址发送 MiMo API Key，仅检查连接和可用模型',
    affected: [baseUrl],
  });
  if (!confirmation.ok) return confirmation.response;

  let response: Response;
  try {
    response = await fetch(`${baseUrl}/models`, {
      method: 'GET',
      // 官方鉴权头为 `api-key`（与 Python 适配器一致）；Bearer 在真实 Key 下会误报 401。
      headers: { 'api-key': settings.apiKey },
      signal: AbortSignal.timeout(8_000),
      cache: 'no-store',
      redirect: 'error',
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    return NextResponse.json({
      ok: false, type: 'network',
      message: timedOut ? `连接 ${baseUrl} 超时（8 秒无响应），请检查网络或服务地址` : `无法连接 ${baseUrl}：${detail}`,
    } satisfies TestBody);
  }

  const payload = await response.json().catch(() => null) as { data?: { id?: unknown }[]; error?: { message?: unknown; code?: unknown } } | null;
  const upstream = typeof payload?.error?.message === 'string' ? payload.error.message : '';
  if (response.status === 401) return NextResponse.json({ ok: false, type: 'credential', message: `API Key 无效或已过期（401）${upstream ? `：${upstream}` : ''}` } satisfies TestBody);
  if (response.status === 403) return NextResponse.json({ ok: false, type: 'permission', message: `该 Key 无权访问此服务或模型（403）${upstream ? `：${upstream}` : ''}` } satisfies TestBody);
  if (response.status === 404) return NextResponse.json({ ok: false, type: 'address', message: `地址不可用（404）：${baseUrl}/models 不存在，请确认服务地址是否正确` } satisfies TestBody);
  if (response.status === 429) return NextResponse.json({ ok: false, type: 'rate_limit', message: `请求过于频繁或配额受限（429）${upstream ? `：${upstream}` : ''}，稍后重试` } satisfies TestBody);
  if (response.status >= 500) return NextResponse.json({ ok: false, type: 'server', message: `MiMo 服务端错误（${response.status}）${upstream ? `：${upstream}` : ''}` } satisfies TestBody);
  if (!response.ok) return NextResponse.json({ ok: false, type: 'server', message: `连接测试失败（${response.status}）${upstream ? `：${upstream}` : ''}` } satisfies TestBody);

  const models = Array.isArray(payload?.data) ? payload!.data!.map(item => String(item?.id ?? '')).filter(Boolean) : [];
  const modelAvailable = models.includes(MIMO_TTS_MODEL) || models.length === 0;
  return NextResponse.json({
    ok: true, type: 'ok',
    message: models.length
      ? `连接正常，发现 ${models.length} 个可用模型${modelAvailable ? `，包含 ${MIMO_TTS_MODEL}` : `，未列出 ${MIMO_TTS_MODEL}（仍可能可用）`}`
      : '连接正常（服务未返回模型列表，将按约定模型名调用）',
    models: models.slice(0, 50),
    modelAvailable,
  } satisfies TestBody);
}
