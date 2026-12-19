'use client';
import { useEffect, useState } from 'react';
import { confirmFetch } from '@/lib/confirm-client';

type Masked = { defaultProvider: 'local' | 'mimo'; baseUrl: string; model: string; configured: boolean; apiKeyMask: string };
type TestResult = { ok: boolean; type: string; message: string; models?: string[] } | null;

const OFFICIAL_BASE_URL = 'https://api.xiaomimimo.com/v1';

/**
 * #468 设置 → 通用设置 → 语音克隆：默认方案、Base URL、API Key（掩码态）、测试连接。
 * Key 只以密码框提交，读取接口只回掩码，本组件不持有明文。
 */
export function VoiceCloneSettings() {
  const [settings, setSettings] = useState<Masked>({ defaultProvider: 'local', baseUrl: OFFICIAL_BASE_URL, model: '', configured: false, apiKeyMask: '' });
  const [apiKeyDraft, setApiKeyDraft] = useState('');
  const [keyAction, setKeyAction] = useState<'keep' | 'replace' | 'clear'>('keep');
  const [onlineConfirmed, setOnlineConfirmed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [test, setTest] = useState<TestResult>(null);

  useEffect(() => {
    let stopped = false;
    void fetch('/api/settings/mimo-tts', { cache: 'no-store' }).then(response => response.json()).then((result: Masked) => {
      if (!stopped && result && typeof result.baseUrl === 'string') setSettings(result);
    }).catch(() => { if (!stopped) setError('读取语音克隆设置失败'); });
    return () => { stopped = true; };
  }, []);

  async function save() {
    setSaving(true); setError(''); setMessage(''); setTest(null);
    try {
      const body: Record<string, unknown> = { defaultProvider: settings.defaultProvider, baseUrl: settings.baseUrl };
      if (keyAction === 'clear') body.apiKey = null;
      else if (keyAction === 'replace') body.apiKey = apiKeyDraft.trim();
      const response = await confirmFetch('/api/settings/mimo-tts', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, message => window.confirm(message));
      const result = await response.json();
      if (!response.ok) throw new Error(result.error ?? '保存语音克隆设置失败');
      setSettings(result);
      setApiKeyDraft(''); setKeyAction('keep');
      setMessage(settings.defaultProvider === 'mimo'
        ? '已保存在线方案。试听与语音任务将使用 MiMo-V2.5-TTS-VoiceClone；已有本地音频不受影响，再次生成时按当前方案重算。'
        : '已保存本地方案。新发起的试听和语音任务使用本地 F5-TTS。');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '保存语音克隆设置失败');
    } finally { setSaving(false); }
  }

  async function testConnection() {
    setTesting(true); setError(''); setMessage(''); setTest(null);
    try {
      const response = await confirmFetch('/api/settings/mimo-tts/test', { method: 'POST' }, message => window.confirm(message));
      const result = await response.json() as TestResult;
      if (response.status === 409) { setTest({ ok: false, type: 'config', message: '未确认发送凭据，未执行连接测试' }); return; }
      setTest(result ?? { ok: false, type: 'server', message: '连接测试无响应' });
    } catch (cause) {
      setTest({ ok: false, type: 'network', message: cause instanceof Error ? cause.message : '连接测试失败' });
    } finally { setTesting(false); }
  }

  const selectingOnline = settings.defaultProvider === 'mimo';
  const needsOnlineConfirm = selectingOnline && !onlineConfirmed;

  return (
    <section className="settings-card voice-clone-card">
      <p className="eyebrow">VOICE CLONE</p>
      <h2>语音克隆</h2>
      <p className="muted">选择场景旁白的默认合成方案。本地方案完全离线；在线方案用你的声音样本调用 MiMo 服务。</p>

      <label className="field-label">默认克隆方案</label>
      <div className="voice-clone-options">
        <label className={`voice-clone-option ${settings.defaultProvider === 'local' ? 'selected' : ''}`}>
          <input type="radio" name="tts-provider" checked={settings.defaultProvider === 'local'} onChange={() => setSettings(current => ({ ...current, defaultProvider: 'local' }))} />
          <b>本地 F5-TTS（离线）</b>
          <small>沿用参考转录与纠音逻辑；断网可用。已有安装及未配置用户默认此方案。</small>
        </label>
        <label className={`voice-clone-option ${selectingOnline ? 'selected' : ''}`}>
          <input type="radio" name="tts-provider" checked={selectingOnline} onChange={() => { setSettings(current => ({ ...current, defaultProvider: 'mimo' })); setOnlineConfirmed(false); }} />
          <b>MiMo-V2.5-TTS-VoiceClone（在线）</b>
          <small>用参考音频克隆声音在线合成，速度通常显著更快。</small>
        </label>
      </div>

      <label className="field-label">MiMo 服务地址</label>
      <input className="input" value={settings.baseUrl} placeholder={OFFICIAL_BASE_URL} onChange={event => setSettings(current => ({ ...current, baseUrl: event.target.value }))} />

      <label className="field-label">MiMo API Key</label>
      {settings.configured && keyAction !== 'replace' && keyAction !== 'clear'
        ? <div className="general-voice-status configured"><i />已配置（{settings.apiKeyMask}）</div>
        : <input className="input" type="password" autoComplete="off" spellCheck={false} value={apiKeyDraft} placeholder={settings.configured ? '输入新 Key 以替换当前凭据' : '输入 MiMo API Key'} onChange={event => { setApiKeyDraft(event.target.value); setKeyAction('replace'); }} />}
      {settings.configured && (
        <div className="voice-clone-key-actions">
          {keyAction === 'replace' && apiKeyDraft
            ? <button type="button" className="button subtle" onClick={() => { setApiKeyDraft(''); setKeyAction('keep'); }}>取消替换</button>
            : <button type="button" className="button subtle" onClick={() => setKeyAction('replace')}>替换 Key</button>}
          <button type="button" className="button subtle" onClick={() => { setKeyAction('clear'); setApiKeyDraft(''); }}>清除 Key</button>
        </div>
      )}

      {selectingOnline && (
        <div className="settings-card voice-clone-notice">
          <p className="hint"><b>在线方案说明：</b>参考录音和本次旁白文本会发送给所配置的服务（{settings.baseUrl || '未设置地址'}）。只在你主动选择并确认后才会发送。</p>
          <label className="voice-clone-confirm">
            <input type="checkbox" checked={onlineConfirmed} onChange={event => setOnlineConfirmed(event.target.checked)} />
            我已了解：选择在线方案后，参考录音和旁白文本会发送给上述服务
          </label>
          {!settings.configured && <p className="error-box">尚未配置 MiMo API Key，在线方案不可用。</p>}
        </div>
      )}

      <div className="voice-clone-actions">
        <button type="button" className="button subtle" disabled={testing || saving} onClick={() => void testConnection()}>
          {testing ? '测试中…' : '测试连接'}
        </button>
        <button type="button" className="button primary" disabled={saving || needsOnlineConfirm} onClick={() => void save()}>
          {saving ? '正在保存…' : '保存语音克隆设置'}
        </button>
      </div>
      {needsOnlineConfirm && <p className="hint">选择在线方案后，请勾选上方确认再保存。</p>}
      {test && <p className={test.ok ? 'settings-success' : 'error-box'} role="status">{test.message}</p>}
      {error && <p className="error-box">{error}</p>}
      {message && <p className="settings-success">{message}</p>}
    </section>
  );
}
