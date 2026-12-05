'use client';
import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { RestoreProject } from './production-tools';
import { useRouter } from 'next/navigation';
import { styles } from '@m2v/styles';
import type { BrandKit, StyleId } from '@m2v/schema';
import { brandKitOptionLabel } from '@/lib/brand-kit-ui';
import { confirmFetch } from '@/lib/confirm-client';

type ProjectRow = { id: string; name: string; status: string; styleId: string; createdAt: string; sceneCount: number; busy: boolean; busyStage: string | null };
const styleIds: StyleId[] = ['minimal-tech', 'clean-light', 'academic', 'social-short', 'whiteboard'];
const labels: Record<string, string> = { awaiting_source_review: '待确认正文', created: '新建', extracting: '读取资料', analyzing: '分析中', storyboarding: '生成分镜', awaiting_review: '待审核', generating_audio: '生成语音', rendering: '渲染中', encoding: '编码中', completed: '已完成', failed: '失败' };
const analysisProgress: Record<string, number> = { created: 8, extracting: 20, analyzing: 58, storyboarding: 82 };

export function Dashboard({ initialProjects }: { initialProjects: ProjectRow[] }) {
  const [pptCapability, setPptCapability] = useState<{ preservePptx: boolean; message: string } | null>(null);
  const [projects, setProjects] = useState(initialProjects); const [open, setOpen] = useState(false); const [busy, setBusy] = useState(false); const [error, setError] = useState(''); const [file, setFile] = useState<File | null>(null); const [text, setText] = useState(''); const [name, setName] = useState(''); const [styleId, setStyleId] = useState<StyleId>('minimal-tech'); const [aspectRatio, setAspectRatio] = useState<'16:9' | '9:16'>('16:9'); const [importMode, setImportMode] = useState<'rebuild' | 'preserve'>('rebuild'); const [generationMode, setGenerationMode] = useState<'standard' | 'html'>('standard'); const [preferAI, setPreferAI] = useState(false); const [brandKits, setBrandKits] = useState<BrandKit[]>([]); const [brandKitId, setBrandKitId] = useState(''); const brandKitTouched = useRef(false); const [manageProject, setManageProject] = useState<ProjectRow | null>(null); const [manageMode, setManageMode] = useState<'rename' | 'delete' | null>(null); const [manageName, setManageName] = useState(''); const [manageBusy, setManageBusy] = useState(false); const [manageError, setManageError] = useState(''); const router = useRouter();
  const [query, setQuery] = useState(''); const [statusFilter, setStatusFilter] = useState(''); const [sort, setSort] = useState<'updated' | 'created' | 'name'>('updated');
  // #470 免模型体验项目：GET /api/demo 探测（示例包完整性 + 渲染组件）→ POST /api/demo/open 打开独立副本 → 跳转。
  // 路径以已批定稿为准（Chief 裁决：实现对齐契约 /open，前端不动）。
  const [demoProbe, setDemoProbe] = useState<{ available: boolean; missing: string[]; renderOk: boolean; renderMissing: string[] } | null>(null);
  const [demoBusy, setDemoBusy] = useState(false);
  const params = new URLSearchParams(); if (query.trim()) params.set('q', query.trim()); if (statusFilter) params.set('status', statusFilter); if (sort !== 'updated') params.set('sort', sort);
  const queryString = params.toString();
  const filtered = Boolean(query.trim() || statusFilter || sort !== 'updated');
  async function loadProjects(signal?: AbortSignal) {
    const response = await fetch(`/api/projects${queryString ? `?${queryString}` : ''}`, { cache: 'no-store', signal });
    if (response.ok) setProjects(await response.json() as ProjectRow[]);
  }
  // Typing re-queries after a short pause so the list does not flicker per keystroke.
  // #294: every change re-queries, including clearing the last filter or restoring the default
  // sort; only the first mount is skipped, because the server already rendered the full list.
  const firstQuery = useRef(true);
  useEffect(() => {
    if (firstQuery.current) { firstQuery.current = false; if (!filtered) return; }
    const controller = new AbortController();
    const timer = window.setTimeout(() => { void loadProjects(controller.signal).catch(() => { /* keep the current list */ }); }, 250);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [queryString]);
  const hasActiveAnalysis = projects.some(project => project.busy || Object.hasOwn(analysisProgress, project.status));
  useEffect(() => {
    if (!open || !file?.name.toLowerCase().endsWith('.pptx')) return;
    const controller = new AbortController();
    setPptCapability(null);
    setImportMode('rebuild');
    void fetch('/api/capabilities', { cache: 'no-store', signal: controller.signal })
      .then(response => response.json())
      .then(result => { if (!controller.signal.aborted) setPptCapability(result); })
      .catch(() => { if (!controller.signal.aborted) setPptCapability({ preservePptx: false, message: '无法检测演示软件，请确认 Python 服务已启动后重试。' }); });
    return () => controller.abort();
  }, [open, file]);
  useEffect(() => { if (manageProject && projects.some(project => project.id === manageProject.id && project.busy)) { setManageProject(null); setManageMode(null); } }, [projects, manageProject]);
  // 新建视频时读取品牌库：有默认品牌就默认选中，用户改选后不再覆盖。
  useEffect(() => {
    let stopped = false;
    void fetch('/api/settings/brand-kits', { cache: 'no-store' })
      .then(response => response.json())
      .then(result => {
        if (stopped) return;
        const kits = Array.isArray(result.brandKits) ? result.brandKits as BrandKit[] : [];
        setBrandKits(kits);
        if (!brandKitTouched.current) {
          const preferred = kits.find(kit => kit.isDefault);
          if (preferred) setBrandKitId(preferred.id);
        }
      })
      .catch(() => { /* 品牌库读取失败不能阻塞新建视频；仍然可以选择“无品牌”。 */ });
    return () => { stopped = true; };
  }, []);
  useEffect(() => {
    if (!hasActiveAnalysis) return;
    let stopped = false;
    const poll = async () => {
      try {
        const response = await fetch(`/api/projects${queryString ? `?${queryString}` : ''}`, { cache: 'no-store' });
        if (!response.ok) return;
        const current = await response.json() as ProjectRow[];
        if (!stopped) setProjects(current);
      } catch { /* Retry on the next interval while the local app is running. */ }
    };
    const timer = window.setInterval(poll, 1500);
    return () => { stopped = true; window.clearInterval(timer); };
  }, [hasActiveAnalysis, queryString]);
  async function create() { setBusy(true); setError(''); try { const form = new FormData(); form.set('name', name); form.set('text', text); form.set('styleId', styleId); form.set('aspectRatio', aspectRatio); form.set('importMode', importMode); form.set('generationMode', generationMode); form.set('preferLocalAI', String(preferAI)); form.set('brandKitId', brandKitId); if (file) form.set('file', file); const response = await fetch('/api/projects', { method: 'POST', body: form }); const result = await response.json(); if (!response.ok) throw new Error(result.error); router.push(`/project/${result.id}`); } catch (e) { setError(e instanceof Error ? e.message : '创建失败'); } finally { setBusy(false); } }
  // #470: 打开体验项目 = 每次 POST 都新建独立副本（不覆盖旧副本/原始示例），成功直接进项目页。
  // 缺件（422 code=demo_missing + missing[]）原样展示 + 附环境自检修复入口；探测接口不存在（旧后端）则不显示入口。
  // 渲染组件缺失（GET render.ok=false）不拦打开——编辑/预览不受影响，只挂警示与修复链接，导出时由渲染链如实报错。
  useEffect(() => {
    let stopped = false;
    void fetch('/api/demo', { cache: 'no-store' })
      .then(response => response.ok ? response.json() : null)
      .then((result: { available?: boolean; missing?: unknown; render?: { ok?: boolean; missing?: unknown } } | null) => {
        if (stopped || !result || typeof result !== 'object') return;
        const list = (value: unknown) => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
        setDemoProbe({
          available: result.available !== false,
          missing: list(result.missing),
          renderOk: result.render?.ok !== false,
          renderMissing: list(result.render?.missing),
        });
      })
      .catch(() => { /* 无体验包接口时不显示入口，不报错 */ });
    return () => { stopped = true; };
  }, []);
  async function openDemo() {
    if (demoBusy) return; // 防重复点击：进行中忽略再次打开。
    setDemoBusy(true); setError('');
    try {
      const response = await fetch('/api/demo/open', { method: 'POST' });
      const result = await response.json().catch(() => ({})) as { id?: string; name?: string; status?: string; error?: string; code?: string; missing?: unknown };
      if (!response.ok || typeof result.id !== 'string') {
        const missing = Array.isArray(result.missing) ? result.missing.filter((item): item is string => typeof item === 'string') : [];
        throw new Error(`${result.error ?? `打开体验项目失败（HTTP ${response.status}）`}${missing.length ? `；缺失：${missing.join('、')}` : ''}`);
      }
      router.push(`/project/${result.id}`);
    } catch (e) {
      setError(`${e instanceof Error ? e.message : '打开体验项目失败'}。可到「环境自检」检查示例资源与渲染组件。`);
    } finally { setDemoBusy(false); }
  }
  function openManage(project: ProjectRow, mode: 'rename' | 'delete') { if (project.busy) return; setManageProject(project); setManageMode(mode); setManageName(project.name); setManageError(''); }
  async function submitManage() {
    if (!manageProject || !manageMode) return;
    if (manageMode === 'rename' && !manageName.trim()) { setManageError('项目名称不能为空'); return; }
    setManageBusy(true); setManageError('');
    try {
      const response = manageMode === 'rename'
        ? await fetch(`/api/projects/${manageProject.id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: manageName.trim() }) })
        : await confirmFetch(`/api/projects/${manageProject.id}`, { method: 'DELETE' });
      const result = response.status === 204 ? null : await response.json();
      if (!response.ok) throw new Error(result?.error ?? (manageMode === 'rename' ? '修改项目失败' : '删除项目失败'));
      setProjects(current => manageMode === 'rename' ? current.map(item => item.id === manageProject.id ? { ...item, name: result.name } : item) : current.filter(item => item.id !== manageProject.id));
      setManageProject(null); setManageMode(null);
    } catch (e) { setManageError(e instanceof Error ? e.message : '操作失败'); }
    finally { setManageBusy(false); }
  }
  return <main className="shell"><header className="topbar"><Link className="brand" href="/">知影 <span>LOCAL STUDIO</span></Link><div className="top-actions"><RestoreProject /><Link className="button subtle" href="/environment">环境自检</Link><Link className="button subtle" href="/tasks">任务中心</Link><span className="local-indicator"><i /> 本地工作区</span><Link className="button subtle" href="/settings">设置</Link>{demoProbe && <button className="button subtle" disabled={demoBusy || !demoProbe.available} title={demoProbe.available ? '打开随安装包提供的免模型示例项目（每次打开都是干净副本）' : `示例资源缺失：${demoProbe.missing.join('、') || '未知缺项'}；请到环境自检修复后重试`} onClick={() => void openDemo()}>{demoBusy ? '正在打开…' : '打开体验项目'}</button>}{demoProbe && !demoProbe.renderOk && <Link className="text-button" href="/environment" title={`渲染组件缺失${demoProbe.renderMissing.length ? `：${demoProbe.renderMissing.join('、')}` : '：ffmpeg/ffprobe 等不可用'}；编辑与预览不受影响，导出前请修复`}>⚠ 渲染组件缺失，去环境自检</Link>}<button className="button primary" onClick={() => setOpen(true)}>＋ 新建视频</button></div></header>{demoProbe && !demoProbe.available && <p className="error-box" role="alert">体验项目示例资源缺失：{demoProbe.missing.join('、') || '未知缺项'}，修复后重试。<Link href="/environment">去环境自检</Link></p>}{error && !open && <p className="error-box">{error}</p>}<section className="hero"><div><p className="eyebrow">AI EXPLAINER VIDEO STUDIO</p><h1>把复杂知识，讲得清楚。</h1><p className="hero-sub">从资料到分镜、声音与视频，在你的电脑上完成。</p></div><div className="hero-art"><div className="orb orb-a"/><div className="orb orb-b"/><div className="art-card"><span>资料</span><b>→</b><span>故事板</span><b>→</b><span>视频</span></div><div className="art-wave">▂▅▃▇▅▂▆▃▅</div></div></section><section className="section-head"><div><h2>最近项目</h2><p>你的本地创作空间</p></div><span className="count-pill">{projects.length.toString().padStart(2, '0')} 个项目</span></section><div className="project-filters"><input className="input" placeholder="搜索项目名称或正文" value={query} onChange={e => setQuery(e.target.value)} /><select value={statusFilter} onChange={e => setStatusFilter(e.target.value)}><option value="">全部状态</option>{Object.entries(labels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select><select value={sort} onChange={e => setSort(e.target.value as 'updated' | 'created' | 'name')}><option value="updated">按更新时间</option><option value="created">按创建时间</option><option value="name">按名称</option></select>{filtered && <button className="text-button" onClick={() => { setQuery(''); setStatusFilter(''); setSort('updated'); }}>清除筛选</button>}</div>{projects.length ? <div className="project-grid">{projects.map((p, i) => <article className="project-card" key={p.id}><Link href={`/project/${p.id}`} className="project-card-link"><div className={`project-thumb thumb-${i % 4}`}><span className="thumb-kicker">{styles[p.styleId as StyleId]?.name ?? 'VIDEO PROJECT'}</span><strong>{p.name}</strong><span className="thumb-bars">▰ ▰ ▰</span></div><div className="project-info"><div><h3>{p.name}</h3><p>{new Date(p.createdAt).toLocaleDateString('zh-CN')} · {p.sceneCount} 个场景</p></div><span className={`status status-${p.busy ? 'analyzing' : p.status}`}>{p.busy ? '执行中' : labels[p.status] ?? p.status}</span></div>{p.busy && <div className="project-progress"><div className="project-progress-label"><span>{labels[p.busyStage ?? p.status] ?? p.busyStage ?? labels[p.status] ?? '处理中'}</span><span>{analysisProgress[p.status] ?? 55}%</span></div><div className="project-progress-track"><span style={{ width: `${analysisProgress[p.status] ?? 55}%` }} /></div></div>}</Link><div className="project-actions"><button className="text-button" disabled={p.busy} title={p.busy ? '执行过程中暂不可修改' : undefined} onClick={() => openManage(p, 'rename')}>重命名</button><button className="text-button project-delete" disabled={p.busy} title={p.busy ? '执行过程中暂不可删除' : undefined} onClick={() => openManage(p, 'delete')}>删除项目</button></div></article>)}</div> : <div className="empty"><div className="empty-icon">✳</div>{filtered ? <><h3>没有匹配的项目</h3><p>调整搜索关键词或筛选条件后再试。</p><button className="button subtle" onClick={() => { setQuery(''); setStatusFilter(''); setSort('updated'); }}>清除筛选</button></> : <><h3>从一份资料开始</h3><p>导入 PDF、Markdown 或粘贴文本，生成第一条知识视频。</p><button className="button primary" onClick={() => setOpen(true)}>创建第一个项目</button></>}</div>}
  {open && <div className="modal-backdrop" onMouseDown={e => e.target === e.currentTarget && setOpen(false)}><div className="modal"><button className="modal-close" onClick={() => setOpen(false)}>×</button><p className="eyebrow">NEW VIDEO</p><h2>新建讲解视频</h2><p className="muted">选择一份资料，让 AI 帮你整理成故事板。</p><label className="field-label">项目名称</label><input className="input" placeholder="例如：量子计算入门" value={name} onChange={e => setName(e.target.value)} /><label className="field-label">导入 PDF、Markdown 或 PowerPoint</label><label className="file-drop"><input type="file" accept="application/pdf,.pdf,text/markdown,.md,.markdown,.pptx,application/vnd.openxmlformats-officedocument.presentationml.presentation" onChange={e => setFile(e.target.files?.[0] ?? null)} /><span className="file-icon">↑</span><b>{file?.name ?? '点击选择 PDF、Markdown 或 PPTX 文件'}</b><small>支持 PDF、.md、.markdown、.pptx，也可以粘贴文本或输入网页链接</small></label>{file?.name.toLowerCase().endsWith('.pptx') && <><label className="field-label">PPT 处理方式</label><div className="style-select"><button className={`style-chip ${importMode === 'rebuild' ? 'selected' : ''}`} onClick={() => setImportMode('rebuild')}>提取内容重建</button><button className={`style-chip ${importMode === 'preserve' ? 'selected' : ''}`} disabled={!pptCapability?.preservePptx} onClick={() => setImportMode('preserve')}>保留原页画面</button></div>{(!pptCapability || !pptCapability.preservePptx) && <p className="hint" role="status">{pptCapability?.message ?? '正在检测本机演示软件…'}</p>}</>}<label className="field-label">网页链接（可选）</label><input className="input" type="url" placeholder="https://example.com/article" value={(text.toLowerCase().startsWith("https://") || text.toLowerCase().startsWith("http://")) ? text : ''} onChange={e => setText(e.target.value)} /><label className="field-label">或粘贴文本</label><textarea className="input textarea" placeholder="粘贴文章、笔记或讲解素材…" value={(text.toLowerCase().startsWith("https://") || text.toLowerCase().startsWith("http://")) ? '' : text} onChange={e => setText(e.target.value)} /><label className="field-label">场景生成方式</label><div className="style-select"><button className={`style-chip ${generationMode === 'standard' ? 'selected' : ''}`} onClick={() => setGenerationMode('standard')}>普通方式</button><button className={`style-chip ${generationMode === 'html' ? 'selected' : ''}`} onClick={() => setGenerationMode('html')}>HTML 方式</button></div><p className="hint">普通方式沿用现有分镜；HTML 方式为每个场景生成独立的 HTML 画面。</p><label className="field-label">画幅</label><div className="style-select"><button className={`style-chip ${aspectRatio === '16:9' ? 'selected' : ''}`} onClick={() => setAspectRatio('16:9')}>横屏 16:9</button><button className={`style-chip ${aspectRatio === '9:16' ? 'selected' : ''}`} onClick={() => setAspectRatio('9:16')}>竖屏 9:16</button></div><label className="field-label">视频风格</label><div className="style-select">{styleIds.map(id => <button key={id} className={`style-chip ${styleId === id ? 'selected' : ''}`} onClick={() => setStyleId(id)}>{styles[id].name}</button>)}</div><label className="field-label">品牌套件</label><select className="input" value={brandKitId} disabled={busy} onChange={e => { brandKitTouched.current = true; setBrandKitId(e.target.value); }}><option value="">无品牌</option>{brandKits.map(kit => <option key={kit.id} value={kit.id}>{brandKitOptionLabel(kit)}</option>)}</select><p className="hint">{brandKits.length ? '品牌只影响颜色、字体与 Logo，不会影响视频风格的选择；创建后仍可在项目编辑器里更换。' : '还没有品牌套件。可以先不选品牌，之后到“设置 → 品牌套件”创建。'}</p><label className="checkbox-row"><input type="checkbox" checked={preferAI} onChange={e => setPreferAI(e.target.checked)} /> 必须使用本地 Ollama 生成（不可用时显示错误）</label>{error && <p className="error-box">{error}</p>}<button className="button primary create-button" disabled={busy || (!file && !text.trim())} onClick={create}>{busy ? '正在整理资料…' : '生成故事板 →'}</button></div></div>}
  {manageProject && manageMode && <div className="modal-backdrop" onMouseDown={e => e.target === e.currentTarget && !manageBusy && setManageProject(null)}><section className="modal manage-modal" role="dialog" aria-modal="true" aria-labelledby="manage-title"><button className="modal-close" disabled={manageBusy} onClick={() => setManageProject(null)}>×</button><p className="eyebrow">PROJECT SETTINGS</p><h2 id="manage-title">{manageMode === 'rename' ? '重命名项目' : '删除项目'}</h2>{manageMode === 'rename' ? <><p className="muted">修改项目名称，之后可以在项目列表中查看。</p><label className="field-label" htmlFor="project-rename">项目名称</label><input id="project-rename" className="input" maxLength={100} value={manageName} onChange={e => setManageName(e.target.value)} onKeyDown={e => e.key === 'Enter' && void submitManage()} autoFocus /></> : <p className="muted">确定删除“{manageProject.name}”吗？项目的场景、作业和导出视频也会一并删除，此操作无法撤销。</p>}{manageError && <p className="error-box">{manageError}</p>}<div className="manage-actions"><button className="button subtle" disabled={manageBusy} onClick={() => setManageProject(null)}>取消</button><button className={`button ${manageMode === 'delete' ? 'danger' : 'primary'}`} disabled={manageBusy} onClick={() => void submitManage()}>{manageBusy ? '处理中…' : manageMode === 'delete' ? '确认删除' : '保存名称'}</button></div></section></div>}
  </main>;
}

