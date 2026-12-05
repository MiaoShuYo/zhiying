'use client';
import { useEffect, useRef, useState } from 'react';

/**
 * #474 资料重新导入弹窗（资料预览界面与产物期共用）——字段以 Bruce 最终版为准：
 * GET  `{ currentKind, filename, importMode, updatedAt, impact:{storyboardScenes,audioScenes,exports},
 *        reconfirm:{importMode}, canReplace, blockedReason }`
 * POST multipart `file/text/importMode/expectedUpdatedAt/invalidateStoryboard`
 *      → 202 `{ok,status:'extracting',jobId}`，异步结果轮询 `GET /source` 的 `replace:{inProgress,error}`。
 *
 * 流程：表单（字段语义与新建项目 POST /api/projects 一致）→ 影响面确认 → 提交（busy 全禁防重复）
 * → 成功回调刷新预览。失败/取消零副作用：只在 POST 成功后通知父组件，异步失败由 /source 的
 * replace.error 原样展示，旧资料由后端保证零改动。
 */

export type ReimportImpact = {
  storyboardScenes?: number;
  audioScenes?: number;
  exports?: number;
};

export type ReimportPreview = {
  currentKind?: string | null;
  filename?: string | null;
  importMode?: 'rebuild' | 'preserve';
  updatedAt?: string | null;
  impact?: ReimportImpact;
  /** PPTX 相关（当前资料为 PPTX）时契约要求重新确认原页保留/内容重建。 */
  reconfirm?: { importMode?: boolean };
  canReplace?: boolean;
  blockedReason?: string | null;
};

/** `GET /api/projects/{id}/source` 里后端为 #474 增加的替换状态字段。 */
export type ReplaceState = { inProgress?: boolean; error?: string | null };

const ACCEPT = 'application/pdf,.pdf,text/markdown,.md,.markdown,.pptx,application/vnd.openxmlformats-officedocument.presentationml.presentation';

/** 与新建项目一致的 URL 判定：以 http(s):// 开头的文本视为网页链接。 */
export function isUrlLike(text: string): boolean {
  const value = text.trim().toLowerCase();
  return value.startsWith('https://') || value.startsWith('http://');
}

/** 提交前的本地校验：必须提供文件或非空文本；返回 null 表示可进入确认步骤。 */
export function reimportValidation(input: { file: File | null; text: string }): string | null {
  if (input.file) return null;
  if (!input.text.trim()) return '请选择本地文件、填写网页链接，或粘贴文本';
  return null;
}

/** 确认弹窗的影响面文案：有产物时逐条列出，无产物不虚增恐吓。 */
export function describeReimportImpact(impact: ReimportImpact | null | undefined): string[] {
  if (!impact) return [];
  const lines: string[] = [];
  if ((impact.storyboardScenes ?? 0) > 0) lines.push(`当前已有 ${impact.storyboardScenes} 个分镜场景，它们基于旧资料；重新生成分镜前请勿据此导出，可在下方勾选直接清除。`);
  if ((impact.audioScenes ?? 0) > 0) lines.push(`已有 ${impact.audioScenes} 个场景生成过语音，替换后需重新生成语音。`);
  if ((impact.exports ?? 0) > 0) lines.push(`已有 ${impact.exports} 份导出记录；历史成片文件不会被删除或静默覆盖，但不再代表新资料的内容。`);
  return lines;
}

/** POST 错误：409 stale_source 给可操作指引，其余原样透传（含 project_busy 现有文案）。 */
export function replaceErrorMessage(status: number, body: Record<string, unknown>): string {
  const message = typeof body.error === 'string' ? body.error : `重新导入失败（HTTP ${status}）`;
  return body.code === 'stale_source' ? `${message}；资料已在其他窗口更新，请关闭弹窗刷新后重试` : message;
}

/**
 * 异步替换结果轮询：POST 202 后每 5s 查一次 `GET /source` 的 `replace` 字段，
 * 直到 `inProgress` 消失（成功或失败回滚）。返回 null=成功/无状态，字符串=失败原因。
 */
export async function pollReplaceOutcome(
  projectId: string,
  options: { attempts?: number; intervalMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<string | null> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const attempts = options.attempts ?? 120; // PDF 解析上限 600s，5s × 120 覆盖
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (attempt > 0) await new Promise(resolve => setTimeout(resolve, options.intervalMs ?? 5_000));
    let payload: { replace?: ReplaceState } | null = null;
    try {
      const response = await fetchImpl(`/api/projects/${projectId}/source`, { cache: 'no-store' });
      payload = response.ok ? await response.json() as { replace?: ReplaceState } : null;
    } catch { continue; } // 网络抖动继续轮询，不误判失败
    const state = payload?.replace;
    if (!state) return null; // 后端未返回 replace 字段或已清除：按无状态处理
    if (!state.inProgress) return state.error || null;
  }
  return '替换状态查询超时，请刷新页面确认资料是否已更新';
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  const result = await response.json().catch(() => ({})) as Record<string, unknown>;
  if (!response.ok) throw new Error(replaceErrorMessage(response.status, result));
  return result;
}

type Props = {
  projectId: string;
  open: boolean;
  onClose: () => void;
  /** POST 成功后触发：父组件负责刷新预览/项目数据或启动结果轮询。 */
  onReplaced: (info: { async: boolean }) => void;
};

export function ReimportModal({ projectId, open, onClose, onReplaced }: Props) {
  const [file, setFile] = useState<File | null>(null);
  const [text, setText] = useState('');
  const [importMode, setImportMode] = useState<'rebuild' | 'preserve'>('rebuild');
  const [pptCapability, setPptCapability] = useState<{ preservePptx: boolean; message: string } | null>(null);
  const [preview, setPreview] = useState<ReimportPreview | null>(null);
  const [previewError, setPreviewError] = useState('');
  const [previewLoading, setPreviewLoading] = useState(false);
  const [phase, setPhase] = useState<'form' | 'confirm'>('form');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  /** A 方案（Bruce 最终版）：默认保留旧分镜（=不触发 invalidateStoryboard），勾选才清除。 */
  const [clearStoryboard, setClearStoryboard] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // 打开时取影响面预览。expectedUpdatedAt 是必传字段：GET 失败就拦在表单步，
  // 不发出缺乐观锁的 POST（否则后端也会 400，报错还更难懂）。
  useEffect(() => {
    if (!open) return;
    let stopped = false;
    setFile(null); setText(''); setPhase('form'); setError(''); setSubmitting(false); setPreview(null); setPreviewError(''); setPreviewLoading(true); setClearStoryboard(false); setImportMode('rebuild');
    void fetch(`/api/projects/${projectId}/source/replace`, { cache: 'no-store' })
      .then(response => response.ok ? response.json() : Promise.reject(new Error(`读取资料状态失败（HTTP ${response.status}）`)))
      .then((result: ReimportPreview | null) => {
        if (stopped) return;
        setPreview(result);
        // PPT 处理方式初始值取当前项目值（POST 缺省也沿用当前值，前后端一致）。
        if (result?.importMode === 'rebuild' || result?.importMode === 'preserve') setImportMode(result.importMode);
      })
      .catch(cause => { if (!stopped) setPreviewError(cause instanceof Error ? cause.message : '读取资料状态失败'); })
      .finally(() => { if (!stopped) setPreviewLoading(false); });
    return () => { stopped = true; };
  }, [open, projectId]);

  // PPT 能力检测与新建项目一致：选中 pptx 才查；不重置 importMode（替换场景保留当前值为初始选择）。
  useEffect(() => {
    if (!open || !file?.name.toLowerCase().endsWith('.pptx')) return;
    const controller = new AbortController();
    void fetch('/api/capabilities', { cache: 'no-store', signal: controller.signal })
      .then(response => response.json())
      .then(result => { if (!controller.signal.aborted) setPptCapability(result); })
      .catch(() => { if (!controller.signal.aborted) setPptCapability({ preservePptx: false, message: '无法检测演示软件，请确认 Python 服务已启动后重试。' }); });
    return () => controller.abort();
  }, [open, file]);

  if (!open) return null;
  const isPptx = Boolean(file?.name?.toLowerCase().endsWith('.pptx'));
  const validation = reimportValidation({ file, text });
  const storyboardCount = preview?.impact?.storyboardScenes;
  const showClearChoice = storyboardCount === undefined || storyboardCount > 0;
  const blocked = preview?.canReplace === false;
  // reconfirm.importMode：当前为 PPTX 即需重新确认；新选文件是 PPTX 时同样展示（扩展名可判）。
  const pptReconfirm = Boolean(preview?.reconfirm?.importMode);
  const pptModeApplies = isPptx || (pptReconfirm && !file && !text.trim());

  async function submit() {
    if (submitting) return; // 防重复提交：进行中一律忽略再次点击。
    setSubmitting(true); setError('');
    try {
      const form = new FormData();
      if (file) form.set('file', file);
      if (text) form.set('text', text);
      if (isPptx) form.set('importMode', importMode);
      // 乐观锁：把打开弹窗时的 updatedAt 回传，资料被并发改过则 409 stale_source。
      if (preview?.updatedAt) form.set('expectedUpdatedAt', preview.updatedAt);
      if (showClearChoice && clearStoryboard) form.set('invalidateStoryboard', 'true');
      const response = await fetch(`/api/projects/${projectId}/source/replace`, { method: 'POST', body: form });
      const result = await readJson(response);
      if (response.status === 202 || result.status === 'extracting' || result.status === 'analyzing') {
        // 202 异步解析：交给父组件轮询 GET /source 的 replace 字段，弹窗收起。
        onReplaced({ async: true });
        onClose();
        return;
      }
      onReplaced({ async: false });
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '重新导入失败');
    } finally {
      setSubmitting(false);
    }
  }

  const impactLines = describeReimportImpact(preview?.impact);
  // expectedUpdatedAt 必传（§474）：GET 没拿到 updatedAt 就不允许进入确认步。
  const missingLock = !preview?.updatedAt;

  return (
    <div className="modal-backdrop" onMouseDown={event => { if (event.target === event.currentTarget && !submitting) onClose(); }}>
      <section className="modal" role="dialog" aria-modal="true" aria-labelledby="reimport-title">
        <button className="modal-close" disabled={submitting} onClick={onClose}>×</button>
        <p className="eyebrow">REIMPORT SOURCE</p>
        <h2 id="reimport-title">重新导入资料</h2>
        <p className="muted">新资料解析成功后将替换当前资料，项目名称、画幅、风格和声音配置保持不变。解析失败时保留原有资料。</p>

        {phase === 'form' && <>
          <label className="field-label">导入 PDF、Markdown 或 PowerPoint</label>
          <label className="file-drop">
            <input ref={fileInputRef} type="file" accept={ACCEPT} disabled={submitting} onChange={event => setFile(event.currentTarget.files?.[0] ?? null)} />
            <span className="file-icon">↑</span>
            <b>{file?.name ?? '点击选择 PDF、Markdown 或 PPTX 文件'}</b>
            <small>支持 PDF、.md、.markdown、.pptx，也可以粘贴文本或输入网页链接；可选择与当前相同类型的文件</small>
          </label>
          {pptModeApplies && <>
            <label className="field-label">PPT 处理方式（与资料类型相关，请重新确认）</label>
            <div className="style-select">
              <button type="button" className={`style-chip ${importMode === 'rebuild' ? 'selected' : ''}`} disabled={submitting} onClick={() => setImportMode('rebuild')}>提取内容重建</button>
              <button type="button" className={`style-chip ${importMode === 'preserve' ? 'selected' : ''}`} disabled={submitting || !pptCapability?.preservePptx} onClick={() => setImportMode('preserve')}>保留原页画面</button>
            </div>
            {(!pptCapability || !pptCapability.preservePptx) && <p className="hint" role="status">{pptCapability?.message ?? '正在检测本机演示软件…'}</p>}
          </>}
          {pptReconfirm && !isPptx && (file || text.trim()) && <p className="hint" role="status">当前项目按「{importMode === 'preserve' ? '保留原页画面' : '提取内容重建'}」处理 PPT；新资料不是 PPTX 时该设置保持不变、不参与本次解析。</p>}
          <label className="field-label">网页链接（可选）</label>
          <input className="input" type="url" disabled={submitting} placeholder="https://example.com/article" value={isUrlLike(text) ? text : ''} onChange={event => setText(event.target.value)} />
          <label className="field-label">或粘贴文本（可选）</label>
          <textarea className="input textarea" disabled={submitting} placeholder="粘贴文章、笔记或讲解素材…" value={isUrlLike(text) ? '' : text} onChange={event => setText(event.target.value)} />
          {validation && <p className="hint" role="status">{validation}</p>}
          {previewLoading && <p className="hint" role="status">正在读取资料状态…</p>}
          {previewError && <p className="error-box" role="alert">{previewError}；请关闭弹窗后重试（读取成功才能拿到防覆盖校验，暂不能提交）。</p>}
          {blocked && <p className="error-box" role="alert">{preview?.blockedReason || '项目正在执行任务，完成或停止前不能替换资料。'}</p>}
        </>}

        {phase === 'confirm' && <div className="batch-impact" role="status">
          <b>确认后将替换当前资料</b>
          <p>旧资料及在预览中手动编辑的内容将被新资料替换；解析失败时保留原有资料，可重新尝试。</p>
          <p>保持不变：项目 ID、名称、创建时间、画幅、风格、生成模式、品牌套件、声音档案与字幕配置。</p>
          {impactLines.map(line => <p key={line}>{line}</p>)}
          {showClearChoice && (
            <label className="voice-clone-confirm">
              <input type="checkbox" checked={clearStoryboard} disabled={submitting} onChange={event => setClearStoryboard(event.target.checked)} />
              清除旧分镜与章节检查点，替换后按新资料重新生成分镜（历史成片与导出记录保留）
            </label>
          )}
          {!clearStoryboard && showClearChoice && (
            <p className="tools-warning" role="alert">已选择保留旧分镜：它基于旧资料，与新资料无关；重新生成分镜前请勿据此导出，也不要把旧分镜当作新资料的有效产物。</p>
          )}
          {preview?.currentKind && <p className="hint">当前来源：{preview.currentKind}{preview.filename ? `（${preview.filename}）` : ''}；新资料将按其类型重新解析（可跨类型替换）。</p>}
          <p className="hint">你选择的输入：{file ? `文件 ${file.name}` : isUrlLike(text) ? `网页 ${text.trim()}` : `粘贴文本（${text.trim().length} 字）`}{isPptx ? ` · PPT 处理方式：${importMode === 'preserve' ? '保留原页画面' : '提取内容重建'}` : ''}</p>
        </div>}

        {error && <p className="error-box" role="alert">{error}</p>}

        <div className="manage-actions">
          {phase === 'form'
            ? <>
              <button type="button" className="button subtle" disabled={submitting} onClick={onClose}>取消</button>
              <button type="button" className="button primary" disabled={Boolean(validation) || blocked || previewLoading || missingLock} onClick={() => setPhase('confirm')}>下一步</button>
            </>
            : <>
              <button type="button" className="button subtle" disabled={submitting} onClick={() => setPhase('form')}>返回修改</button>
              <button type="button" className="button primary" disabled={submitting} onClick={() => void submit()}>{submitting ? '正在导入…' : '确认重新导入'}</button>
            </>}
        </div>
      </section>
    </div>
  );
}
