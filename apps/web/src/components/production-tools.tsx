'use client';
import { useEffect, useState, type CSSProperties, type ReactNode } from 'react';
import { SubtitleSchema, VisualPlanSchema, SfxCueSchema, SoundEffectsSettingsSchema, applyDensitySettings, autoFixVisualQuality, visualQualityAudit, defaultVisualDensitySettings, estimateVisualDensity, decideVisualTemplate, visualTemplateSupportsScene, templates, cloneScene, storyboardWarnings, renderValidationLabels, batchImpact, applyBatch, type BatchChanges, type BatchImpact, type RenderValidation, type Storyboard, type Scene, type StyleId, type SubtitleSettings, type VisualDensitySettings, type VisualTemplateId, type SfxCueId } from '@m2v/schema';
import { styles, stylePackOptions } from '@m2v/styles';
import { AssetManager } from './asset-manager';
import { CaptionTimeline } from './caption-editor';
import { PageReview } from './page-review';
import { DraftNumberInput } from './draft-number-input';
import { StructureReview } from './source-structure';
import { normalizePageInfo, type ExtractionMeta, type PageInfo } from '@/lib/extraction';
import { SnapshotVerifier, StoragePanel } from './maintenance-panel';
import { confirmFetch } from '@/lib/confirm-client';
import { ReimportModal, pollReplaceOutcome, type ReplaceState } from './reimport-modal';
import type { VisualQaFinding, VisualQaRenderEvidence } from '@m2v/schema';

type Asset = { path: string; name: string; displayName?: string; kind?: string; attribution?: string; license?: string; licenseUrl?: string; sourceUrl?: string; licenseClass?: string; requiresAttribution?: boolean; warnings?: string[] };
type Snapshot = { id: string; createdAt: string; locked: boolean; bytes: number };
export type DeliveryRecord = { status: 'ready' | 'failed'; name?: string; bytes?: number; files?: number; missing: { step: string; message: string }[]; error?: string; attempts: number; updatedAt: string; fileExists?: boolean; revision?: number; qc?: { status: string; errors: number; warnings: number }; stale?: 'qc-blocking' | 'project-changed' | null };
type Export = { id: string; status: string; stage: string; progress: string | null; error: string | null; createdAt: string; outputPath?: string | null; inputJson?: string | null; validation?: RenderValidation | null; videoState?: 'current' | 'superseded' | 'missing'; delivery?: DeliveryRecord | null };
const deliveryStepLabels: Record<string, string> = { render: '成片渲染', validation: '成片校验', qc: '质检', video: '视频文件', subtitles: '字幕时间轴', cover: '封面图', backup: '项目备份', package: '打包 ZIP' };

export function deliveryState(delivery?: DeliveryRecord | null) {
  if (!delivery) return 'missing' as const;
  if (delivery.status === 'failed') return 'failed' as const;
  if (delivery.stale) return 'stale' as const;
  return delivery.fileExists ? 'ready' as const : 'expired' as const;
}

export function deliveryMissingText(delivery: DeliveryRecord) {
  return delivery.missing.map(item => `${deliveryStepLabels[item.step] ?? item.step}（${item.message}）`).join('、');
}

/** Why an existing archive can no longer be handed out as the current delivery. */
export function deliveryStaleText(delivery: DeliveryRecord) {
  if (delivery.stale === 'qc-blocking') return '生成时质检未通过（存在阻断问题），当前质检仍未通过，这个包不能再作为交付依据。';
  if (delivery.stale === 'project-changed') return '生成之后项目又有修改，包内内容已不是最新版本。';
  return '';
}

export function ExportDelivery({ delivery, busy, onDownload, onRegenerate }: { delivery?: DeliveryRecord | null; busy: boolean; onDownload: () => void; onRegenerate: () => void }) {
  const state = deliveryState(delivery);
  return (
    <div className="task-failure">
      <b>交付包：{state === 'missing' ? '未生成' : state === 'failed' ? '生成失败' : state === 'ready' ? '已生成' : state === 'stale' ? '已过期' : '文件已过期'}</b>
      {delivery && <span className="task-failure-detail">
        {delivery.name ?? ''}{delivery.bytes ? ` · ${(delivery.bytes / 1024 / 1024).toFixed(1)} MB` : ''}
        {delivery.files ? ` · ${delivery.files} 个文件` : ''} · 第 {delivery.attempts} 次生成
        {delivery.updatedAt ? ` · ${new Date(delivery.updatedAt).toLocaleString()}` : ''}
      </span>}
      {state === 'failed' && delivery && (
        <span className="task-failure-detail">
          {delivery.error ?? '交付包生成失败'}
          {delivery.missing.length > 0 ? `：缺少 ${deliveryMissingText(delivery)}` : ''}
        </span>
      )}
      {state === 'stale' && delivery && <span className="task-failure-detail">{deliveryStaleText(delivery)}请重新生成后再交付。</span>}
      {state === 'expired' && <span className="task-failure-detail">交付包文件已被清理，需要重新生成。</span>}
      <span>
        {state === 'ready' && (
          <button className="button subtle" disabled={busy} onClick={onDownload}>{busy ? '下载中…' : '再次下载'}</button>
        )}
        <button className="button subtle" disabled={busy} onClick={onRegenerate}>
          {busy ? '打包中…' : delivery ? '重新生成交付包' : '生成交付包'}
        </button>
      </span>
    </div>
  );
}
/**
 * Hands the ZIP to the browser's own download stack. A 14 MB package must not go through
 * fetch + blob: buffering it in the page is what turned a finished archive into a failed request.
 */
function startDownload(url: string, name?: string) {
  const link = document.createElement('a');
  link.href = url; link.download = name ?? ''; link.rel = 'noopener';
  document.body.appendChild(link); link.click(); link.remove();
}
async function json(response: Response) { const result = await response.json(); if (!response.ok) throw new Error(result.error ?? '操作失败'); return result; }
type PersistedVisualQa = { jobId: string; report: { phase?: string; completed?: boolean; findings?: VisualQaFinding[]; staticFallbacks?: { sceneId: string; reason: string }[]; audioWarnings?: string[]; evidence?: VisualQaRenderEvidence; artifacts?: { contactSheet?: string; motionStrip?: string } } };
function RenderedVisualQaPanel({ id, board, disabled, onSelect, onChange, save }: { id: string; board: Storyboard; disabled: boolean; onSelect: (index: number) => void; onChange: (board: Storyboard) => void; save: (board?: Storyboard) => Promise<boolean> }) {
  const [result, setResult] = useState<PersistedVisualQa | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [preview, setPreview] = useState<ReturnType<typeof autoFixVisualQuality> | null>(null);
  const [actionMessage, setActionMessage] = useState('');
  useEffect(() => {
    let active = true;
    void fetch('/api/projects/' + encodeURIComponent(id) + '/visual-qa')
      .then(async response => response.ok ? await response.json() as PersistedVisualQa : null)
      .then(value => { if (active) { setResult(value); setLoaded(true); } })
      .catch(() => { if (active) setLoaded(true); });
    return () => { active = false; };
  }, [id]);
  if (!loaded) return <div className="settings-card visual-qa-rendered"><h3>最近一次成片视觉 QA</h3><p className="hint">正在读取导出后的质检结果。</p></div>;
  if (!result) return <div className="settings-card visual-qa-rendered"><h3>最近一次成片视觉 QA</h3><p className="hint">还没有带持久报告的已完成导出。</p></div>;
  const findings = result.report.findings ?? [];
  const artifacts = '/api/projects/' + encodeURIComponent(id) + '/visual-qa?jobId=' + encodeURIComponent(result.jobId) + '&file=';
  return <div className="settings-card visual-qa-rendered">
    <h3>最近一次成片视觉 QA</h3>
    <p className="hint">{result.report.completed === false ? '质检证据生成不完整。' : '检查实际成片抽帧与 Remotion 布局。'} · {findings.length} 项 · Job {result.jobId}</p>
    {result.report.staticFallbacks?.length ? <ul>{result.report.staticFallbacks.map(item => <li key={item.sceneId}>{item.sceneId}：{item.reason}</li>)}</ul> : null}
    {result.report.audioWarnings?.length ? <ul>{result.report.audioWarnings.map((warning, index) => <li key={`audio-warning-${index}`}>{warning}</li>)}</ul> : null}
    <div className="v11-row">
      <a className="button subtle" href={artifacts + 'contact-sheet.html'} target="_blank" rel="noreferrer">查看关键帧联系表</a>
      <a className="button subtle" href={artifacts + 'motion-strip.html'} target="_blank" rel="noreferrer">查看转场运动条</a>
      <button className="button subtle" disabled={disabled || !result.report.evidence || findings.length === 0} onClick={() => { setActionMessage(''); setPreview(autoFixVisualQuality(board, { maxRounds: 2, phase: 'post-render', renderEvidence: result.report.evidence })); }}>预览安全修复</button>
    </div>
    {findings.length === 0 ? <p role="status">当前采样规则检查通过。</p> : <ul>{findings.map((finding, index) => {
      const sceneIndex = board.scenes.findIndex(sceneItem => sceneItem.id === finding.sceneId);
      const frame = finding.location.frame;
      const screenshotMatch = (finding.location.screenshotPath ?? '').match(/(?:^|[\\/])(preflight|after)[\\/](frame-\d{6}\.png)$/);
      const image = screenshotMatch ? artifacts + encodeURIComponent(`${screenshotMatch[1]}/${screenshotMatch[2]}`) : undefined;
      return <li key={finding.sceneId + '-' + finding.code + '-' + frame + '-' + index}>
        <button className="text-button" disabled={disabled || sceneIndex < 0} onClick={() => { if (sceneIndex >= 0) onSelect(sceneIndex); }}>
          {sceneIndex >= 0 ? '场景 ' + (sceneIndex + 1) : finding.sceneId}{finding.location.beatId ? ' · beat ' + finding.location.beatId : ''} · 第 {frame} 帧：{finding.message}
        </button>
        {image && <a className="text-button" href={image} target="_blank" rel="noreferrer">查看截图</a>}
      </li>;
    })}</ul>}
    {preview && <div className="batch-impact" role="status">
      <b>修复预览 · 最多两轮 · 剩余 {preview.report.findings.length} 项</b>
      <p className="hint">缩放修复为本地渲染拟合方案；应用后请重新渲染并检查新报告中的实际帧。</p>
      <div className="v11-row">
        <button className="button primary" disabled={disabled || preview.storyboard === board} onClick={() => {
          const next = preview.storyboard;
          onChange(next);
          void save(next).then(saved => {
            if (!saved) setActionMessage('修复没有保存成功，请重试。');
            else { setActionMessage('修复已保存；重新渲染后会生成新的实际帧报告。'); setPreview(null); }
          }).catch(error => setActionMessage(String(error)));
        }}>应用修复</button>
        <button className="button subtle" disabled={disabled} onClick={() => setPreview(null)}>关闭</button>
      </div>
      {actionMessage && <p role="status">{actionMessage}</p>}
    </div>}
  </div>;
}
const safeLink = (value?: string) => value && /^https?:\/\//i.test(value) ? value : undefined;
const templateLabels: Record<VisualTemplateId, string> = { hero: '标题 / 重点', comparison: '左右对比', diagram: '流程关系', timeline: '时间线', chart: '数据图表' };
function VisualTemplateThumbnail({ templateId }: { templateId: VisualTemplateId }) {
  const ink = '#24384f', accent = '#43b9aa', panel: CSSProperties = { borderRadius: 3, background: '#dce5ec' };
  const line = (width: string, color = '#9eacb9') => <i style={{ display: 'block', height: 4, width, borderRadius: 4, background: color }} />;
  const node = (width: number, height: number) => <i style={{ display: 'block', width, height, borderRadius: 4, background: '#dce5ec', border: `1px solid ${accent}` }} />;
  const children: Record<VisualTemplateId, ReactNode> = {
    hero: <><span style={{ ...panel, width: 18, height: 4, background: accent }} />{line('72%', ink)}{line('92%')}{line('58%')}</>,
    comparison: <span style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 5, width: '100%' }}><i style={{ ...panel, height: 37, borderTop: `3px solid ${accent}` }} /><i style={{ ...panel, height: 37, borderTop: `3px solid ${ink}` }} /></span>,
    diagram: <span style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-around', width: '100%' }}>{node(17, 17)}<b style={{ color: accent, fontSize: 10 }}>›</b>{node(17, 17)}<b style={{ color: accent, fontSize: 10 }}>›</b>{node(17, 17)}</span>,
    timeline: <span style={{ display: 'flex', flexDirection: 'column', justifyContent: 'space-around', width: '100%', height: '100%', borderLeft: `2px solid ${accent}`, paddingLeft: 7 }}>{line('78%', ink)}{line('58%')}{line('90%', ink)}</span>,
    chart: <span style={{ display: 'flex', alignItems: 'end', justifyContent: 'space-around', width: '100%', height: '100%', borderBottom: `2px solid ${ink}` }}>{[15, 28, 21, 39].map((height, index) => <i key={index} style={{ width: 10, height, background: index % 2 ? ink : accent, borderRadius: '3px 3px 0 0' }} />)}</span>,
  };
  return <span aria-hidden="true" data-template-thumbnail={templateId} style={{ display: 'flex', flexDirection: 'column', justifyContent: 'center', gap: 6, width: 118, height: 60, padding: 8, boxSizing: 'border-box', border: '1px solid #d4dce4', borderRadius: 8, background: '#f7f9fb' }}>{children[templateId]}</span>;
}
export const licenseLabels: Record<string, string> = { 'public-domain': '公有领域', 'cc-by': 'CC BY · 需署名', 'cc-by-sa': 'CC BY-SA · 需署名并相同方式共享', other: '其他许可', unknown: '许可未知' };export function ProductionTools({ id, board, active, assets, busy, save, onChange, onSelect, reload, speed, focus, onRegenerateAudio }: { id: string; board: Storyboard; active: number; assets: Asset[]; busy: boolean; save: (board?: Storyboard) => Promise<boolean>; onChange: (board: Storyboard) => void; onSelect: (index: number) => void; reload: () => Promise<void>; speed: number; focus?: { section: string; nonce: number; sceneIndex?: number; cueIndex?: number } | null; onRegenerateAudio?: (sceneId: string) => void }) {
  const storageRefreshKey = JSON.stringify({ assets: assets.map(asset => asset.path), scenes: board.scenes.map(scene => [scene.audioSrc, scene.visual]), bgmSrc: board.bgmSrc });
  const [section, setSection] = useState('layout'), [message, setMessage] = useState(''), [working, setWorking] = useState(false);
  const [selected, setSelected] = useState<string[]>([]), [seconds, setSeconds] = useState(6), [batchStyle, setBatchStyle] = useState<StyleId>(board.styleId);
  const [visualQaPreview, setVisualQaPreview] = useState<ReturnType<typeof autoFixVisualQuality> | null>(null);
  const [batch, setBatch] = useState<BatchChanges>({}), [impact, setImpact] = useState<BatchImpact | null>(null), [undoBoard, setUndoBoard] = useState<Storyboard | null>(null);
  const [snapshots, setSnapshots] = useState<Snapshot[]>([]), [customTemplates, setCustomTemplates] = useState<{ name: string; scene: Scene }[]>([]);
  const [fragment, setFragment] = useState(''), [preview, setPreview] = useState('');
  // #474: 产物期（已有分镜/语音/成片）的重新导入入口；影响面提示由弹窗展示。
  const [reimportOpen, setReimportOpen] = useState(false);
  const [densityDraft, setDensityDraft] = useState<VisualDensitySettings>(board.visualDensity ?? defaultVisualDensitySettings);
  const [densityPreview, setDensityPreview] = useState<Storyboard | null>(null);
  const scene = board.scenes[active]; const subtitle = SubtitleSchema.parse(board.subtitles ?? {});
  const disabled = busy || working;
  const minimalPreset = subtitle.preset === 'minimal';
  const backgroundDisabled = disabled || minimalPreset;
  useEffect(() => { setFragment(''); setPreview(''); }, [scene?.id]);
  useEffect(() => { setDensityDraft(board.visualDensity ?? defaultVisualDensitySettings); setDensityPreview(null); }, [board.visualDensity]);
  useEffect(() => { if (focus) setSection(focus.section); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [focus?.nonce]);
  useEffect(() => { void fetch('/api/templates').then(json).then(setCustomTemplates).catch(error => setMessage(String(error))); }, []);
  async function run(action: () => Promise<void>) { setWorking(true); setMessage(''); try { await action(); } catch (error) { setMessage(error instanceof Error ? error.message : '操作失败'); } finally { setWorking(false); } }
  async function saved() { if (!await save()) throw new Error('请先处理分镜保存错误'); }
  function patchScene(patch: Partial<Scene>) { setUndoBoard(board); onChange({ ...board, scenes: board.scenes.map((item, index) => index === active ? { ...item, ...patch, ...(patch.speechSpeed !== undefined || patch.sentencePause !== undefined ? { audioSrc: undefined, audioKey: undefined, audioDuration: undefined, wordTimings: undefined, subtitleCues: undefined } : {}) } : item) }); }
  function chooseVisualTemplate(value: string) {
    if (!value) { patchScene({ visualPlan: undefined }); return; }
    const templateId = value as VisualTemplateId;
    const intents: Record<VisualTemplateId, 'hook' | 'comparison' | 'flow' | 'timeline' | 'data-story'> = { hero: 'hook', comparison: 'comparison', diagram: 'flow', timeline: 'timeline', chart: 'data-story' };
    patchScene({ visualPlan: VisualPlanSchema.parse({ ...scene.visualPlan, templateId, narrativeIntent: intents[templateId], selectionReason: undefined, manualOverride: true, provenance: 'user' }) });
  }
  function reselectVisualTemplate() {
    const decision = decideVisualTemplate(scene);
    if (!decision) return;
    patchScene({ visualPlan: VisualPlanSchema.parse({ ...scene.visualPlan, ...decision, manualOverride: false, provenance: 'rule' }) });
  }
  function addSoundCue(value: string) {
    if (!value) return;
    const cue = SfxCueSchema.parse({ id: crypto.randomUUID(), cueId: value as SfxCueId, license: {} });
    onChange({ ...board, soundEffects: { ...soundSettings, enabled: true }, scenes: board.scenes.map((item, index) => index === active ? { ...item, sfxCues: [...(item.sfxCues ?? []), cue] } : item) });
  }
  function removeSoundCue(cueId: string) { patchScene({ sfxCues: (scene.sfxCues ?? []).filter(cue => cue.id !== cueId) }); }
  function updateSoundSettings(patch: Partial<NonNullable<Storyboard['soundEffects']>>) { onChange({ ...board, soundEffects: { ...soundSettings, ...patch } }); }
  async function loadSnapshots() { setSnapshots(await json(await fetch(`/api/projects/${id}/backups`))); }
  async function backup(action: string, extra: object = {}) {
    await saved(); const result = await json(await confirmFetch(`/api/projects/${id}/backups`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action, ...extra }) }));
    if (result.id) location.assign(`/project/${result.id}`); else { await loadSnapshots(); if (action === 'download') location.assign(`/api/projects/${id}/backups?download=${result.snapshotId}`); }
  }
  const warnings = storyboardWarnings(board);
  const selectedIndexes = board.scenes.flatMap((item, index) => selected.includes(item.id) ? [index] : []);
  const liveImpact = batchImpact(board, selectedIndexes, batch);
  const densityCandidate = applyDensitySettings(board, densityDraft);
  const visualQaReport = visualQualityAudit(board);
  const soundSettings = SoundEffectsSettingsSchema.parse(board.soundEffects ?? {});
  const densityChanges = board.scenes.flatMap((item, index) => {
    const next = densityCandidate.scenes[index];
    const before = estimateVisualDensity(item, board.aspectRatio);
    const beats = next?.visualBeatsProvenance === 'rule' ? next.visualBeats ?? [] : [];
    return beats.length > 1 ? [{ index, title: item.title ?? item.type, beats: beats.length, ratio: Math.round(before.ratio * 100) }] : [];
  });
  const soundBeats = scene.visualBeats?.length ? scene.visualBeats : scene.visualPlan?.beats ?? [];
  const soundTargetIds = [...new Set([
    ...soundBeats.flatMap(beat => beat.targetIds),
    ...(scene.visualPlan?.motionPresets ?? []).map(action => action.targetId),
    ...Object.values(scene.visualPlan?.elementMap ?? {}),
    ...(scene.sfxCues ?? []).flatMap(cue => cue.targetId ? [cue.targetId] : []),
  ])];
  const visualTemplateCandidates = (['hero', 'comparison', 'diagram', 'timeline', 'chart'] as const).filter(templateId => visualTemplateSupportsScene(templateId, scene.type));
  function editBatch(patch: BatchChanges) { setBatch(current => ({ ...current, ...patch })); setImpact(null); }
  function editSubtitle(patch: Partial<SubtitleSettings>) {
    setBatch(current => {
      const subtitles = { ...(current.subtitles ?? {}), ...patch } as Partial<SubtitleSettings>;
      for (const key of Object.keys(subtitles) as (keyof SubtitleSettings)[]) if (subtitles[key] === undefined) delete subtitles[key];
      return { ...current, subtitles: Object.keys(subtitles).length ? subtitles : undefined };
    });
    setImpact(null);
  }
  async function applyBatchChanges() {
    if (!impact || impact.empty) return;
    // #248: the confirmation must apply exactly what was previewed. If the selection or the board
    // changed since, the preview is refreshed instead and the user confirms again.
    if (JSON.stringify(liveImpact) !== JSON.stringify(impact)) {
      setImpact(liveImpact.empty ? null : liveImpact);
      setMessage('选中的场景或分镜已变化，影响范围已按当前选择刷新，请确认后再应用。');
      return;
    }
    const next = applyBatch(board, selectedIndexes, batch);
    setUndoBoard(board); setImpact(null); setBatch({});
    onChange(next);
    if (!await save(next)) throw new Error('批量修改没有保存成功，请重试');
    setMessage(`已修改 ${impact.scenes.length} 个场景 · ${impact.changes} 处变化${impact.staleAudio.length ? `；${impact.staleAudio.length} 个场景需要重新生成语音` : ''}`);
  }
  async function undoBatch() {
    if (!undoBoard) return;
    const target = undoBoard;
    setUndoBoard(null);
    onChange(target);
    if (!await save(target)) throw new Error('撤销没有保存成功，请重试');
    setMessage('已撤销上一项分镜修改');
  }
  return <section className="settings-card production-tools"><div className="tools-tabs"><div className="tabs">{[['layout', '分镜精修'], ['captions', '字幕与节奏'], ['assets', '素材库'], ['backups', '备份与恢复']].map(([key, label]) => <button key={key} className={section === key ? 'active' : ''} onClick={() => { setSection(key); if (key === 'backups') void run(loadSnapshots); }}>{label}</button>)}</div><button type="button" className="text-button" disabled={disabled} title="更换本项目的知识资料；替换前会提示对已有产物的影响" onClick={() => { setMessage(''); setReimportOpen(true); }}>重新导入资料</button></div>{undoBoard && <button className="button subtle" disabled={disabled} onClick={() => void run(undoBatch)}>撤销上一项分镜修改</button>}{message && <p role="status" className="hint">{message}</p>}
  {section === 'layout' && <div className="settings-card"><h3>音效设计</h3><label><input type="checkbox" disabled={disabled} checked={soundSettings.enabled} onChange={event => updateSoundSettings({ enabled: event.currentTarget.checked })} />启用稀疏本地音效</label><div className="v11-row"><label>音效音量<input className="input" type="range" min={0} max={1} step={0.01} disabled={disabled || !soundSettings.enabled} value={soundSettings.volume} onChange={event => updateSoundSettings({ volume: Number(event.currentTarget.value) })} /></label><label>旁白时音效衰减<input className="input" type="range" min={0} max={0.9} step={0.01} disabled={disabled || !soundSettings.enabled} value={soundSettings.voiceDuck} onChange={event => updateSoundSettings({ voiceDuck: Number(event.currentTarget.value) })} /></label><label>旁白时 BGM 衰减<input className="input" type="range" min={0} max={0.9} step={0.01} disabled={disabled || !soundSettings.enabled} value={soundSettings.bgmDuck} onChange={event => updateSoundSettings({ bgmDuck: Number(event.currentTarget.value) })} /></label></div><p className="hint">六种程序化 WAV 均本地生成并带许可来源；素材缺失时静音跳过。音效与 BGM 音量独立，叠加峰值会自动按同时播放数量衰减。</p><select className="input" disabled={disabled || !soundSettings.enabled} value="" onChange={event => addSoundCue(event.currentTarget.value)}><option value="">添加当前场景音效…</option>{[['soft-transition','柔和转场'],['emphasis-tick','强调轻响'],['data-pop','数据提示'],['flow-pulse','流程脉冲'],['success-chime','结论提示音'],['paper-tap','纸张轻敲']].map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select>{(scene.sfxCues ?? []).map(cue => <div className="v11-row" key={cue.id}><span>{({ 'soft-transition': '柔和转场', 'emphasis-tick': '强调轻响', 'data-pop': '数据提示', 'flow-pulse': '流程脉冲', 'success-chime': '结论提示音', 'paper-tap': '纸张轻敲' } as Record<string, string>)[cue.cueId]}</span><label>Beat<select className="input" disabled={disabled} value={cue.beatRef ?? ''} onChange={event => patchScene({ sfxCues: (scene.sfxCues ?? []).map(item => item.id === cue.id ? { ...item, beatRef: event.currentTarget.value || undefined } : item) })}><option value="">按目标定位 / 场景开头</option>{cue.beatRef && !soundBeats.some(beat => beat.id === cue.beatRef) && <option value={cue.beatRef}>缺失：{cue.beatRef}（回退定位）</option>}{soundBeats.map(beat => <option key={beat.id} value={beat.id}>{beat.label ?? beat.id}</option>)}</select></label><label>动画目标<select className="input" disabled={disabled || soundTargetIds.length === 0} value={cue.targetId ?? ''} onChange={event => patchScene({ sfxCues: (scene.sfxCues ?? []).map(item => item.id === cue.id ? { ...item, targetId: event.currentTarget.value || undefined } : item) })}><option value="">不指定</option>{soundTargetIds.map(targetId => <option key={targetId} value={targetId}>{targetId}</option>)}</select></label><label>偏移（秒）<input className="input" type="number" min={0} max={3600} step={0.1} value={cue.offsetSeconds} onChange={event => patchScene({ sfxCues: (scene.sfxCues ?? []).map(item => item.id === cue.id ? { ...item, offsetSeconds: Number(event.currentTarget.value) } : item) })} /></label><button className="button subtle" disabled={disabled} onClick={() => removeSoundCue(cue.id)}>移除</button></div>)}</div>}
  {section === 'layout' && <div className="settings-card visual-qa-panel"><h3>视觉质量检查</h3><p className="hint">导出前按文本密度和真实布局预检，导出后复核成片帧；自动修复最多两轮，仍有动画相关风险时可为未锁定场景关闭动态效果，并在报告中列出原因，不改旁白、画面事实或 Preserve 内容。</p><div className="v11-row"><span>{visualQaReport.findings.length ? `发现 ${visualQaReport.findings.length} 个待处理项` : '当前规则检查通过'}</span><button className="button subtle" disabled={disabled} onClick={() => setVisualQaPreview(autoFixVisualQuality(board, { maxRounds: 2 }))}>运行检查并预览修复</button></div>{visualQaPreview && <div className="batch-impact" role="status"><b>检查了 {visualQaPreview.report.checkedScenes} 个场景 · 修复轮数 {visualQaPreview.report.autoFixRounds}/2 · 剩余 {visualQaPreview.report.findings.length} 项</b>{visualQaPreview.report.staticFallbacks.length > 0 && <ul>{visualQaPreview.report.staticFallbacks.map((fallback, index) => <li key={`static-fallback-${fallback.sceneId}-${index}`}>{fallback.sceneId}：{fallback.reason}</li>)}</ul>}{visualQaPreview.report.findings.length > 0 && <ul>{visualQaPreview.report.findings.map((finding, index) => <li key={`${finding.sceneId}-${finding.code}-${index}`}>{board.scenes.findIndex(item => item.id === finding.sceneId) + 1}. {finding.message}{finding.fixable ? '（可自动修复）' : '（需手动处理）'}<button className="text-button" onClick={() => { const sceneIndex = board.scenes.findIndex(item => item.id === finding.sceneId); if (sceneIndex >= 0) onSelect(sceneIndex); }}>定位：{finding.location.beatId ? 'beat ' + finding.location.beatId + ' · ' : ''}第 {finding.location.frame} 帧</button>{finding.location.screenshotPath && <small>{finding.location.screenshotPath}</small>}</li>)}</ul>}<div className="v11-row"><button className="button primary" disabled={disabled || visualQaPreview.storyboard === board} onClick={() => { setUndoBoard(board); onChange(visualQaPreview.storyboard); setVisualQaPreview(null); }}>应用修复</button><button className="button subtle" onClick={() => setVisualQaPreview(null)}>关闭</button></div></div>}</div>}
  {section === 'layout' && <RenderedVisualQaPanel id={id} board={board} disabled={disabled} onSelect={onSelect} onChange={onChange} save={save} />}
  {section === 'layout' && <div className="settings-card"><h3>视觉风格包</h3><select className="input" disabled={disabled} value={board.stylePack ?? ''} onChange={event => onChange({ ...board, stylePack: (event.currentTarget.value || undefined) as Storyboard['stylePack'] })}><option value="">使用基础风格</option>{stylePackOptions.map(pack => <option key={pack.id} value={pack.id}>{pack.name}</option>)}</select><p className="hint">可选的本地样式叠加层，与现有基础风格和品牌色兼容；Paper Collage Lite 使用程序化纸张纹理，不联网下载素材。</p></div>}
  {section === 'layout' && <><div className="v11-row tools-strip"><label>插入模板<select className="input" disabled={disabled} value="" onChange={event => { const item = [...templates, ...customTemplates][Number(event.target.value)]; if (!item) return; const newScene = { ...structuredClone(item.scene), id: crypto.randomUUID(), audioSrc: undefined, audioKey: undefined, wordTimings: undefined, audioDuration: undefined }; setUndoBoard(board); onChange({ ...board, scenes: [...board.scenes.slice(0, active + 1), newScene, ...board.scenes.slice(active + 1)] }); onSelect(active + 1); }}><option value="">选择场景模板</option>{[...templates, ...customTemplates].map((item, i) => <option key={i} value={i}>{item.name}</option>)}</select></label><button className="button subtle" disabled={disabled} onClick={() => { setUndoBoard(board); onChange({ ...board, scenes: [...board.scenes.slice(0, active + 1), cloneScene(scene), ...board.scenes.slice(active + 1)] }); onSelect(active + 1); }}>复制当前场景</button><button className="button subtle" disabled={disabled} onClick={() => void run(async () => { const result = await json(await fetch('/api/templates', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: scene.title ?? '我的模板', scene }) })); setCustomTemplates(result); setMessage('当前版式已保存为可复用模板'); })}>保存当前为模板</button><label>当前版式<select className="input" disabled={disabled} value={scene.layout ?? 'auto'} onChange={e => patchScene({ layout: e.target.value as Scene['layout'] })}>{[['auto','自动'],['stack','纵向'],['columns','并排'],['compact','紧凑']].map(([v,l]) => <option key={v} value={v}>{l}</option>)}</select></label>{visualTemplateCandidates.length > 0 && <><label>视觉模板<select className="input" disabled={disabled} value={scene.visualPlan?.templateId ?? ''} onChange={e => chooseVisualTemplate(e.target.value)}><option value="">默认结构</option>{visualTemplateCandidates.map(templateId => <option key={templateId} value={templateId}>{({ hero: '标题 / 重点', comparison: '左右对比', diagram: '流程关系', timeline: '时间线', chart: '数据图表' })[templateId]}</option>)}</select></label><button className="button subtle" disabled={disabled || !decideVisualTemplate(scene)} onClick={reselectVisualTemplate}>按规则重选</button></>}</div>{scene.visualPlan?.manualOverride ? <p className="hint">此场景已锁定手动模板。可用面板上方的撤销按钮恢复上一版式，或按规则重选；选择“默认结构”可移除视觉模板。</p> : scene.visualPlan?.selectionReason && <p className="hint">规则选择：{({ 'title-or-text': '标题或长文本使用重点模板', 'two-column-comparison': '两列结构使用对比模板', 'ordered-flow': '有序节点使用流程模板', 'chronological-events': '时间节点使用时间线模板', 'numeric-data': '数值系列使用图表模板' } as Record<string, string>)[scene.visualPlan.selectionReason]}。仍可手动切换模板。</p>}
    {visualTemplateCandidates.length > 0 && <div className="visual-template-candidate-list" role="group" aria-label="候选视觉模板" style={{ display: 'flex', flexWrap: 'wrap', gap: 8, margin: '10px 0' }}>{visualTemplateCandidates.map(templateId => <button type="button" key={templateId} className={`visual-template-candidate ${scene.visualPlan?.templateId === templateId ? 'selected' : ''}`} aria-pressed={scene.visualPlan?.templateId === templateId} style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 6, padding: 8, border: scene.visualPlan?.templateId === templateId ? '2px solid #398a85' : '1px solid #cbd5de', borderRadius: 10, background: 'white' }} disabled={disabled} onClick={() => chooseVisualTemplate(templateId)}><VisualTemplateThumbnail templateId={templateId} /><span>{templateLabels[templateId]}</span></button>)}</div>}    <div className="settings-card density-settings"><h3>知识密度与分步显示</h3><div className="v11-row"><label><input type="checkbox" disabled={disabled} checked={densityDraft.autoSplit} onChange={e => { setDensityDraft({ ...densityDraft, autoSplit: e.target.checked }); setDensityPreview(null); }} /> 自动分步显示</label><label>内容策略<select className="input" disabled={disabled} value={densityDraft.strategy} onChange={e => { setDensityDraft({ ...densityDraft, strategy: e.target.value as VisualDensitySettings['strategy'] }); setDensityPreview(null); }}><option value="concise">精炼</option><option value="balanced">平衡</option><option value="complete">完整</option></select></label><label><input type="checkbox" disabled={disabled} checked={Boolean(board.reducedMotion)} onChange={e => onChange({ ...board, reducedMotion: e.target.checked })} /> 减弱动态效果</label><button className="button subtle" disabled={disabled} onClick={() => setDensityPreview(densityCandidate)}>预览影响范围</button></div><p className="hint">预算按画幅、标题/正文字号估算并预留字幕与 Logo 安全区。已手动覆盖的场景不会被重写；减弱动态效果会使用静态可读状态。应用后可用面板上方的撤销按钮恢复。</p>{densityPreview && <div className="batch-impact" role="status"><b>预览：{densityChanges.length} 个场景将分步呈现</b>{densityChanges.length > 0 && <ul>{densityChanges.map(item => <li key={item.index}>{item.index + 1}. {item.title} · 约 {item.ratio}% 画面高度 · {item.beats} 个旁白 beat</li>)}</ul>}<button className="button primary" disabled={disabled} onClick={() => { setUndoBoard(board); onChange(densityPreview); setDensityPreview(null); }}>应用分步方案</button></div>}</div>
    <details className="batch-panel"><summary><span>批量选择与调整</span><b>已选 {selected.length} 项</b></summary><div className="batch-toolbar"><button className="button subtle" onClick={() => setSelected(board.scenes.map(scene => scene.id))}>全选</button><button className="button subtle" onClick={() => setSelected([])}>清空选择</button><span className="batch-count">共 {board.scenes.length} 个场景</span></div><div className="batch-grid">{board.scenes.map((item, index) => <label key={item.id}><input type="checkbox" checked={selected.includes(item.id)} onChange={e => setSelected(e.target.checked ? [...selected, item.id] : selected.filter(id => id !== item.id))} /><span>{index + 1}. {item.title ?? item.type}</span></label>)}</div><div className="v11-row batch-actions"><label>时长（秒）<input className="input" type="number" min={3} max={3600} value={seconds} onChange={e => setSeconds(Number(e.target.value))} /></label><button className="button subtle" disabled={disabled || !selected.length || seconds < 3 || seconds > 3600} onClick={() => onChange({ ...board, scenes: board.scenes.map(item => selected.includes(item.id) ? { ...item, duration: seconds } : item) })}>批量设置时长</button><select className="input" value={batchStyle} onChange={e => setBatchStyle(e.target.value as StyleId)}>{Object.values(styles).map(style => <option key={style.id} value={style.id}>{style.name}</option>)}</select><button className="button subtle" disabled={disabled || !selected.length} onClick={() => onChange({ ...board, scenes: board.scenes.map(item => selected.includes(item.id) ? { ...item, sceneStyle: batchStyle } : item) })}>批量应用风格</button></div>
    <div className="batch-refine"><p className="field-label">批量精修</p><div className="v11-row"><label>版式<select className="input" disabled={disabled} value={batch.layout ?? ''} onChange={e => editBatch({ layout: e.target.value === '' ? undefined : e.target.value as BatchChanges['layout'] })}><option value="">不修改</option><option value="auto">自动</option><option value="stack">纵向</option><option value="columns">并排</option><option value="compact">紧凑</option></select></label>{([{ key: 'speechSpeed', label: '语速', min: .5, max: 3, step: .05 }, { key: 'sentencePause', label: '句间停顿（秒）', min: 0, max: 3, step: .05 }, { key: 'sceneGap', label: '场景间隔（秒）', min: 0, max: 10, step: .1 }] as const).map(item => <label key={item.key}>{item.label}<input className="input" type="number" placeholder="不修改" disabled={disabled} min={item.min} max={item.max} step={item.step} value={batch[item.key] ?? ''} onChange={e => editBatch({ [item.key]: e.target.value === '' ? undefined : Number(e.target.value) } as BatchChanges)} /></label>)}</div>
      <p className="hint">字幕样式是项目级设置，会同时改变全部 {board.scenes.length} 个场景的字幕，不计入选中场景数。</p>
      <div className="v11-row"><label>字幕预设<select className="input" disabled={disabled} value={batch.subtitles?.preset ?? ''} onChange={e => editSubtitle({ preset: (e.target.value || undefined) as SubtitleSettings['preset'] })}><option value="">不修改</option><option value="minimal">简洁</option><option value="boxed">底板</option><option value="highlight">醒目</option></select></label><label>字幕位置<select className="input" disabled={disabled} value={batch.subtitles?.position ?? ''} onChange={e => editSubtitle({ position: (e.target.value || undefined) as SubtitleSettings['position'] })}><option value="">不修改</option><option value="top">顶部</option><option value="center">居中</option><option value="bottom">底部</option></select></label><label>字幕字号<DraftNumberInput className="input" placeholder="不修改" disabled={disabled} min={18} max={72} allowEmpty value={batch.subtitles?.fontSize} onCommit={fontSize => editSubtitle({ fontSize })} /></label></div>
      <div className="v11-row"><button className="button subtle" disabled={disabled || !selectedIndexes.length || liveImpact.empty} onClick={() => setImpact(liveImpact)}>预览影响范围</button><span className="batch-count">已选 {selectedIndexes.length} 个场景 · 预计 {liveImpact.changes} 处变化</span>{undoBoard && <button className="button subtle" disabled={disabled} onClick={() => void run(undoBatch)}>撤销上一次批量修改</button>}</div>
      {impact && <div className="batch-impact" role="status"><b>{impact.scenes.length} 个场景 · {impact.changes} 处变化</b>{impact.rows.length > 0 && <table><thead><tr><th>场景</th><th>字段</th><th>现在</th><th>之后</th></tr></thead><tbody>{impact.rows.map((row, i) => <tr key={i}><td><button className="text-button" onClick={() => onSelect(row.sceneIndex)}>{row.sceneIndex + 1}. {row.sceneTitle}</button></td><td>{row.label}</td><td>{row.current}</td><td>{row.next}</td></tr>)}</tbody></table>}{impact.projectRows.length > 0 && <><p className="hint">以下改动作用于全部场景的字幕：</p><table><thead><tr><th>范围</th><th>字段</th><th>现在</th><th>之后</th></tr></thead><tbody>{impact.projectRows.map((row, i) => <tr key={i}><td>{row.sceneTitle}</td><td>{row.label}</td><td>{row.current}</td><td>{row.next}</td></tr>)}</tbody></table></>}{impact.staleAudio.length > 0 && <p className="tools-warning"><b>语音需要重新生成</b>{impact.staleAudio.map(index => <span key={index}>场景 {index + 1}<button className="text-button" onClick={() => onSelect(index)}>查看</button>{onRegenerateAudio && <button className="text-button" disabled={disabled} onClick={() => onRegenerateAudio(board.scenes[index].id)}>重新生成语音</button>}</span>)}</p>}<div className="v11-row"><button className="button primary" disabled={disabled} onClick={() => void run(applyBatchChanges)}>应用这些修改</button><button className="button subtle" disabled={disabled} onClick={() => setImpact(null)}>取消</button></div></div>}
    </div></details>
    {warnings.length > 0 && <div role="status" className="tools-warning"><b>排版检查</b>{warnings.map((warning, i) => <p key={i}><button className="text-button" onClick={() => onSelect(warning.index)}>场景 {warning.index + 1}</button>：{warning.message}</p>)}</div>}
  </>}
  {section === 'captions' && <><div className="v11-row"><label><input type="checkbox" disabled={disabled} checked={subtitle.enabled} onChange={e => onChange({ ...board, subtitles: { ...subtitle, enabled: e.target.checked } })} />显示字幕</label><label>字幕预设<select className="input" disabled={disabled} value={subtitle.preset} onChange={e => onChange({ ...board, subtitles: { ...subtitle, preset: e.target.value as typeof subtitle.preset } })}>{[['minimal','简洁'],['boxed','底板'],['highlight','醒目']].map(([v,l]) => <option key={v} value={v}>{l}</option>)}</select></label><label>位置<select className="input" disabled={disabled} value={subtitle.position} onChange={e => onChange({ ...board, subtitles: { ...subtitle, position: e.target.value as typeof subtitle.position } })}>{[['top','顶部'],['center','居中'],['bottom','底部']].map(([v,l]) => <option key={v} value={v}>{l}</option>)}</select></label><label>字号<DraftNumberInput className="input" disabled={disabled} min={18} max={72} value={subtitle.fontSize} onCommit={fontSize => { if (fontSize !== undefined) onChange({ ...board, subtitles: { ...subtitle, fontSize } }); }} /></label><label>文字颜色<input className="input" type="color" disabled={disabled} value={subtitle.color.toLowerCase()} onChange={e => onChange({ ...board, subtitles: { ...subtitle, color: e.target.value.toLowerCase() } })} /><code className="field-readout">{subtitle.color.toLowerCase()}</code></label><label className={minimalPreset ? 'is-muted' : ''}>底板颜色<input className="input" type="color" disabled={backgroundDisabled} value={subtitle.background.toLowerCase()} onChange={e => onChange({ ...board, subtitles: { ...subtitle, background: e.target.value.toLowerCase() } })} /><code className="field-readout">{subtitle.background.toLowerCase()}</code></label><label className={minimalPreset ? 'is-muted' : ''}>底板透明度<input className="input" type="range" disabled={backgroundDisabled} min={0} max={1} step={.01} value={subtitle.backgroundOpacity} onChange={e => onChange({ ...board, subtitles: { ...subtitle, backgroundOpacity: Number(e.target.value) } })} /><code className="field-readout">{subtitle.backgroundOpacity.toFixed(2)}</code></label>{['srt','vtt','ass'].map(format => <button className="button subtle" disabled={disabled} key={format} onClick={() => void run(async () => { await saved(); location.assign(`/api/projects/${id}/subtitles?format=${format}`); })}>导出 {format.toUpperCase()}</button>)}</div><p className="hint">字幕使用旁白对齐时间；未完成对齐的场景采用估算时间。在下方时间轴手动修改后，本场景改用你设定的时间，导出与画面保持一致。位置保留画面 5% 安全边距。</p>{minimalPreset && <p className="hint" role="status">「简洁」预设不绘制底板，底板颜色与底板透明度不会生效；如需底板请切换到「底板」或「醒目」预设。</p>}<div className="v11-row">{([{ key: 'speechSpeed', label: '当前场景语速', min: .5, max: 3, fallback: speed }, { key: 'sentencePause', label: '句间停顿（秒）', min: 0, max: 3, fallback: .12 }, { key: 'sceneGap', label: '场景末间隔（秒）', min: 0, max: 10, fallback: 0 }] as const).map(item => <label key={item.key}>{item.label}<input className="input" disabled={disabled} type="number" step={.1} min={item.min} max={item.max} value={scene[item.key] ?? item.fallback} onChange={e => patchScene({ [item.key]: Number(e.target.value) })} /></label>)}</div>
  <CaptionTimeline scene={scene} portrait={board.aspectRatio === '9:16'} fontSize={subtitle.fontSize} disabled={disabled} focusCueIndex={focus?.sceneIndex === active ? focus.cueIndex : undefined} onChange={cues => patchScene({ subtitleCues: cues })} /><label className="field-label">试听单句或片段（从当前旁白复制）</label><textarea className="input" value={fragment} onChange={e => setFragment(e.target.value)} placeholder={scene.narration.slice(0,80)} /><div className="v11-row"><button className="button subtle" disabled={disabled} onClick={() => setFragment(scene.narration.match(/[^。！？!?]+[。！？!?]?/)?.[0] ?? scene.narration)}>取第一句</button><button className="button primary" disabled={disabled || !fragment.trim()} onClick={() => void run(async () => { await saved(); const result = await json(await fetch(`/api/projects/${id}/voice/preview`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sceneId: scene.id, text: fragment, speed }) })); setPreview(result.src); })}>{working ? '生成试听中…' : '生成片段试听'}</button>{preview && <audio controls src={preview} />}</div></>}
  {section === 'assets' && <><AssetManager id={id} board={board} assets={assets} disabled={disabled} save={save} onChange={onChange} onSelect={onSelect} onReload={reload} onMessage={setMessage} />{scene.type === 'media' && <><h3>当前图片裁切与焦点</h3><div className="v11-row"><select className="input" disabled={disabled} value={scene.image?.fit ?? 'contain'} onChange={e => patchScene({ image: { zoom: 1, x: 50, y: 50, ...scene.image, fit: e.target.value as 'contain' | 'cover' } })}><option value="contain">完整显示</option><option value="cover">填满并裁切</option></select>{(['zoom','x','y'] as const).map(key => <label key={key}>{({zoom:'缩放',x:'水平焦点',y:'垂直焦点'})[key]}<input type="range" disabled={disabled} min={key === 'zoom' ? 1 : 0} max={key === 'zoom' ? 3 : 100} step={key === 'zoom' ? .05 : 1} value={scene.image?.[key] ?? (key === 'zoom' ? 1 : 50)} onChange={e => patchScene({ image: { fit: 'contain', zoom: 1, x: 50, y: 50, ...scene.image, [key]: Number(e.target.value) } })} /></label>)}</div></>}<StoragePanel id={id} disabled={disabled} save={() => save()} reload={reload} refreshKey={storageRefreshKey} /></>}
  {section === 'backups' && <><p>项目包包括源文件、声音参考、图片、旁白、配置和每次导出的成片。V1.0 的旧导出记录共用同一个视频文件，只有最近一次可以下载。恢复后创建新项目。自动快照每 5 分钟最多保存一次，保留最近 10 份未锁定版本。</p><div className="v11-row"><button className="button primary" disabled={disabled} onClick={() => void run(() => backup('download'))}>导出完整项目包</button><button className="button subtle" disabled={disabled} onClick={() => void run(() => backup('snapshot'))}>立即创建快照</button><button className="button subtle" disabled={disabled} onClick={() => void run(() => backup('duplicate'))}>复制项目</button></div>{snapshots.map(snapshot => <div className="v11-row" key={snapshot.id}><span>{new Date(snapshot.createdAt).toLocaleString()} · {(snapshot.bytes / 1024 / 1024).toFixed(1)} MB</span><button className="button subtle" disabled={disabled} onClick={() => void run(() => backup('lock', { snapshotId: snapshot.id, locked: !snapshot.locked }))}>{snapshot.locked ? '解除锁定' : '锁定快照'}</button><button className="button subtle" disabled={disabled} onClick={() => void run(() => backup('restore', { snapshotId: snapshot.id }))}>恢复为新项目</button><SnapshotVerifier id={id} snapshotId={snapshot.id} disabled={disabled} /><a className="button subtle" href={`/api/projects/${id}/backups?download=${snapshot.id}`}>下载</a></div>)}</>}
    <ReimportModal projectId={id} open={reimportOpen} onClose={() => setReimportOpen(false)} onReplaced={result => {
      setReimportOpen(false);
      if (!result.async) {
        setMessage('新资料已替换，已刷新项目数据；与旧资料关联的分镜/语音需重新生成。');
        void reload();
        return;
      }
      // #474 异步解析：轮询 GET /source 的 replace 字段，成功刷新、失败原样展示原因。
      setMessage('新资料已提交解析，完成后自动刷新…');
      void (async () => {
        const failure = await pollReplaceOutcome(id);
        setMessage(failure
          ? `新资料替换失败：${failure}；原有资料与产物未受影响，可重试。`
          : '新资料已替换，已刷新项目数据；与旧资料关联的分镜/语音需重新生成。');
        await reload();
      })();
    }} />
  </section>;
}

export function ExportHistory({ id, busy, onRecheck }: { id: string; busy: boolean; onRecheck?: () => void }) {
  const [exports, setExports] = useState<Export[]>([]), [error, setError] = useState('');
  const [validating, setValidating] = useState('');
  const [deliveryBusy, setDeliveryBusy] = useState('');
  async function validate(jobId: string) {
    setValidating(jobId); setError('');
    try {
      const result = await json(await fetch(`/api/projects/${id}/exports/${jobId}/validate`, { method: 'POST' }));
      setExports(current => current.map(job => job.id === jobId ? { ...job, validation: result.validation } : job));
    } catch (problem) { setError(problem instanceof Error ? problem.message : '校验失败'); } finally { setValidating(''); }
  }
  async function refresh() { try { setExports(await json(await fetch(`/api/projects/${id}/exports`))); } catch (error) { setError(String(error)); } }
  async function readExports(): Promise<Export[] | null> {
    try {
      const rows = await json(await fetch(`/api/projects/${id}/exports`)) as Export[];
      setExports(rows);
      return rows;
    } catch { return null; }
  }
  const deliveryUrl = (jobId: string) => `/api/projects/${id}/delivery/${encodeURIComponent(jobId)}`;
  async function downloadPackage(job: Export) {
    setDeliveryBusy(job.id); setError('');
    try {
      // 只用预检判断能不能下载；ZIP 交给浏览器自己传输，避免大响应体把 fetch 拖成失败。
      const probe = await fetch(`${deliveryUrl(job.id)}?probe=1`, { cache: 'no-store' }).catch(() => null);
      if (probe && !probe.ok) throw new Error((await probe.json().catch(() => ({}))).error ?? '交付包不可下载');
      startDownload(deliveryUrl(job.id), job.delivery?.name);
    } catch (problem) { setError(problem instanceof Error ? problem.message : '下载交付包失败'); } finally { setDeliveryBusy(''); }
  }
  async function deliverPackage(job: Export) {
    setDeliveryBusy(job.id); setError('');
    try {
      const response = await fetch(`/api/projects/${id}/delivery`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jobId: job.id }) }).catch(() => null);
      // The build writes its record before replying, so a dropped connection must not be
      // reported as a failure when the package was in fact generated.
      if (!response) {
        const record = (await readExports())?.find(row => row.id === job.id)?.delivery;
        if (record?.status === 'ready' && !record.stale) { setError(''); await downloadPackage(job); return; }
        throw new Error('与服务器的连接中断，交付包状态未知。请刷新页面后查看导出记录。');
      }
      const data = await response.json().catch(() => null) as { error?: string } | null;
      if (!response.ok) { await refresh(); throw new Error(data?.error ?? '生成交付包失败'); }
      await refresh();
      await downloadPackage(job);
    } catch (problem) { setError(problem instanceof Error ? problem.message : '生成交付包失败'); } finally { setDeliveryBusy(''); }
  }
  useEffect(() => { void refresh(); if (busy) { const timer = setInterval(refresh, 1500); return () => clearInterval(timer); } }, [id, busy]);
  // 接口按创建时间倒序返回：旧的共享 final.mp4 只属于最近一次完成的导出记录。
  const sharedClaimed = exports.some(job => job.outputPath === 'final.mp4');
  const sharedOwner = sharedClaimed ? null : exports.find(job => job.status === 'completed' && !job.outputPath)?.id;
  return (
    <section className="settings-card">
      <h3>导出记录</h3>
      <p className="hint">最新一次尝试总排在最前面；成片、校验与交付包状态分开显示，历史失败不会把更早的成功标成最新。</p>
      {error && <p role="alert">{error}</p>}
      {exports.map((job, index) => {
        let progress: { percent?: number; message?: string } = {};
        try { progress = JSON.parse(job.progress ?? '{}'); } catch {}
        let preset = 'full';
        try { preset = JSON.parse(job.inputJson ?? '{}').preset; } catch {}
        const unavailable = job.status === 'completed' && !job.outputPath && job.id !== sharedOwner;
        const statusText = ({ queued: '排队中', running: '执行中', cancelling: '正在停止并清理', cancelled: '已取消', completed: '已完成', failed: '失败' } as Record<string, string>)[job.status];
        const validationState = job.validation?.ok ? 'ok' : job.validation?.issues.some(issue => issue.blocking) ? 'error' : 'warning';
        const delivery = job.delivery;
        return (
          <div className="settings-card" key={job.id}>
            <b>
              {preset === 'draft' ? '540p 草稿' : '1080p 成片'} · {new Date(job.createdAt).toLocaleString()}
              {index === 0 && <span className="preset-default">最新一次</span>}
              {unavailable ? ' · 历史记录' : ''}
            </b>
            <p>{statusText} {progress.message} {progress.percent !== undefined ? `${progress.percent}%` : ''}</p>
            {progress.percent !== undefined && job.status === 'running' && <progress value={progress.percent} max={100} />}
            {job.validation && (
              <p className={`qc-verdict-line ${validationState}`}>
                成片校验：{job.validation.ok ? '通过' : job.validation.issues.some(issue => issue.blocking) ? '文件不可用' : `${job.validation.issues.length} 项提醒`}
                {' · '}{job.validation.width ?? '?'} × {job.validation.height ?? '?'}
                {' · '}{job.validation.duration === undefined ? '时长未知' : `${job.validation.duration.toFixed(1)} 秒`}
                {' · '}音频轨道 {job.validation.hasAudio ? '有' : '无'}
                {job.validation.issues.length > 0 ? ` · ${job.validation.issues.map(issue => renderValidationLabels[issue.code] ?? issue.code).join('、')}` : ''}
              </p>
            )}
            {job.status === 'completed' && job.videoState === 'superseded' && <p className="qc-verdict-line error">成片文件已被后续导出覆盖，需要重新渲染后再校验。</p>}
            {job.status === 'completed' && job.videoState === 'missing' && <p className="qc-verdict-line error">成片文件缺失或未渲染完成，请重新渲染后再校验。</p>}
            {job.error && <p className="error-text">{job.error}</p>}
            {job.status === 'failed' && onRecheck && <button className="button subtle" onClick={onRecheck}>先做导出前检查再重试</button>}
            {['queued', 'running', 'cancelling'].includes(job.status) && (
              <button className="button danger" disabled={job.status === 'cancelling'} onClick={() => void fetch(`/api/jobs/${job.id}/cancel`, { method: 'POST' }).then(json).then(refresh).catch(error => setError(String(error)))}>取消渲染</button>
            )}
            {job.status === 'completed' && (job.outputPath || job.id === sharedOwner ? (
              <button className="button subtle" disabled={busy} onClick={async () => {
                setError('');
                try {
                  const probe = await fetch(`/api/projects/${id}/output?jobId=${job.id}`, { method: 'HEAD' });
                  if (!probe.ok) {
                    const data = await probe.json().catch(() => ({}));
                    throw new Error(data.error ?? '视频文件不存在，请重新渲染');
                  }
                  window.location.assign(`/api/projects/${id}/output?jobId=${job.id}`);
                } catch (error) { setError(error instanceof Error ? error.message : '下载失败'); }
              }}>下载视频</button>
            ) : <p className="hint">历史记录（视频不可用）：V1.0 的多次导出共用同一个视频文件，这条记录的视频已被后续导出覆盖，文件已不存在。需要成片请重新导出。</p>)}
            {job.status === 'completed' && (
              <button className="text-button" disabled={validating === job.id} onClick={() => void validate(job.id)}>
                {validating === job.id ? '校验中…' : job.validation ? '重新校验成片' : '校验成片文件'}
              </button>
            )}
            {job.status === 'completed' && (
              <ExportDelivery
                delivery={delivery}
                busy={deliveryBusy === job.id}
                onDownload={() => void downloadPackage(job)}
                onRegenerate={() => void deliverPackage(job)}
              />
            )}
          </div>
        );
      })}
    </section>
  );
}

type ExtractionInfo = { kind?: ExtractionMeta['kind']; filename?: string; pages?: number; ocrPages?: number[]; failedPages?: { page: number; error: string }[]; pageInfo?: PageInfo[]; extractedAt?: string };
const pageMarker = /^##\s*(第\s*\d+\s*页|幻灯片\s*\d+)\s*$/;
function splitSource(text: string) {
  const preamble: string[] = []; const pages: { label: string; body: string[] }[] = [];
  for (const line of text.split('\n')) {
    if (pageMarker.test(line.trim())) pages.push({ label: line.trim(), body: [] });
    else if (pages.length) pages[pages.length - 1].body.push(line);
    else preamble.push(line);
  }
  return { preamble, pages };
}
const joinSource = (preamble: string[], pages: { label: string; body: string[] }[]) => [...preamble, ...pages.flatMap(page => [page.label, ...page.body])].join('\n');
function renderPage(body: string) {
  const nodes: ReactNode[] = []; let table: string[][] = [];
  const flushTable = () => {
    if (!table.length) return;
    const rows = table; table = [];
    nodes.push(<table className="preview-table" key={`table-${nodes.length}`}><tbody>{rows.map((row, rowIndex) => <tr key={rowIndex}>{row.map((cell, cellIndex) => rowIndex === 0 ? <th key={cellIndex}>{cell}</th> : <td key={cellIndex}>{cell}</td>)}</tr>)}</tbody></table>);
  };
  for (const line of body.split('\n')) {
    const trimmed = line.trim();
    if (/^\|.*\|$/.test(trimmed)) {
      const cells = trimmed.slice(1, -1).split('|').map(cell => cell.trim());
      if (!cells.every(cell => /^:?-{2,}:?$/.test(cell))) table.push(cells);
      continue;
    }
    flushTable();
    if (!trimmed) continue;
    if (/^#{1,6}\s/.test(trimmed)) nodes.push(<h4 key={nodes.length}>{trimmed.replace(/^#+\s*/, '')}</h4>);
    else if (/^[-*•]\s/.test(trimmed)) nodes.push(<li key={nodes.length}>{trimmed.replace(/^[-*•]\s*/, '')}</li>);
    else nodes.push(<p key={nodes.length}>{trimmed}</p>);
  }
  flushTable();
  return nodes;
}

export function SourceReview({ id, onContinue }: { id: string; onContinue: () => void }) {
  const [text, setText] = useState('');
  const [saved, setSaved] = useState('');
  const [info, setInfo] = useState<ExtractionInfo | null>(null);
  const [stale, setStale] = useState('');
  const [error, setError] = useState(''), [submitting, setBusy] = useState(false), [loading, setLoading] = useState(true);
  // #287: a page re-run replaces the source text with the server's, so editing and submission stay
  // locked until it finishes instead of losing edits made meanwhile.
  const [rerunning, setRerunning] = useState(false);
  const busy = submitting || rerunning;
  const [active, setActive] = useState(0), [view, setView] = useState<'page' | 'raw'>('page');
  // #474: 重新导入入口（解析成功/失败/部分成功三态都在本组件内渲染，一个入口覆盖三态）。
  const [reimportOpen, setReimportOpen] = useState(false);
  const [replaced, setReplaced] = useState('');
  // 后端 /source 增加的替换状态：解析中自动轮询刷新，失败原样展示且旧资料不受影响。
  const [replaceState, setReplaceState] = useState<ReplaceState | null>(null);
  const loadSource = async () => {
    const result = await json(await fetch(`/api/projects/${id}/source`));
    setText(result.sourceText ?? ''); setSaved(result.sourceText ?? ''); setInfo(result.extraction ?? null);
    setReplaceState((result as { replace?: ReplaceState }).replace ?? null);
  };
  useEffect(() => {
    void (async () => {
      setLoading(true); setError('');
      try { await loadSource(); }
      catch (error) { setError(String(error)); }
      finally { setLoading(false); }
    })();
  }, [id]);
  // #474: 异步替换进行中每 5s 重拉一次，直到 inProgress 消失（成功刷新正文/失败展示原因）。
  // 拉取失败时必须换新对象引用触发下一轮，否则一次网络抖动就把轮询永久打断（QA 的轮询竞态）。
  useEffect(() => {
    if (!replaceState?.inProgress) return;
    const timer = window.setTimeout(() => {
      void loadSource().catch(() => { setReplaceState(current => current ? { ...current } : current); });
    }, 5_000);
    return () => window.clearTimeout(timer);
  }, [replaceState]);
  const { preamble, pages } = splitSource(text);
  const index = pages.length ? Math.min(active, pages.length - 1) : 0;
  const current = pages[index];
  // Page headings are structural: PPTX chapters and page order are rebuilt from
  // them, so only the page body is editable and the markers are re-emitted.
  function updateBody(body: string) { setText(joinSource(preamble, pages.map((page, i) => i === index ? { ...page, body: body.split('\n') } : page))); }
  const markersLost = (info?.pages ?? 0) > 0 && pages.length === 0;
  const pageRows = normalizePageInfo({ ...info, pages: info?.pages ?? pages.length });
  // #474: 替换成功后刷新预览；异步解析（202）进入轮询（replace.inProgress 驱动），失败原因原样展示。
  async function handleReplaced(result: { async: boolean }) {
    setReplaced('');
    if (result.async) {
      setReplaceState({ inProgress: true });
      return;
    }
    try {
      setLoading(true); setError(''); setStale('');
      await loadSource();
      setActive(0); setView('page');
      setReplaced('新资料已替换，预览已刷新为新内容；请确认解析结果后再生成分镜。');
    } catch (cause) { setError(String(cause)); }
    finally { setLoading(false); }
  }
  return <section className="settings-card"><div className="v11-row" style={{ justifyContent: 'space-between', alignItems: 'center' }}><h2>抽取结果预览</h2><button type="button" className="button subtle" disabled={busy || loading} onClick={() => { setReplaced(''); setError(''); setReimportOpen(true); }}>重新导入资料</button></div><p>检查页面顺序、表格内容和 OCR 识别结果，可直接编辑后生成故事板。页标题由系统维护，编辑正文不会破坏分页标记。</p>
    {replaced && <p className="settings-success" role="status">{replaced}</p>}
    {replaceState?.inProgress && <p className="hint" role="status">新资料正在解析与替换中，完成后本页自动刷新…</p>}
    {replaceState && !replaceState.inProgress && replaceState.error && <p className="error-box" role="alert">上次重新导入失败：{replaceState.error}；原有资料与预览未受影响，可重试。</p>}
    {loading && <p className="hint">正在读取抽取结果…</p>}
    {error && <p role="alert">{error}</p>}
    {!loading && <>
      <div className="v11-row source-summary">
        <span>共 <b>{pages.length || info?.pages || 0}</b> 页</span>
        <span>正文 <b>{text.replace(/\s+/g, '').length}</b> 字</span>
        {info?.kind && <span>来源 <b>{{ pdf: 'PDF', pptx: 'PPTX', markdown: 'Markdown', url: '网页', text: '文本' }[info.kind] ?? info.kind}</b></span>}
        {info?.ocrPages?.length ? <span>OCR 识别页 <b>{info.ocrPages.join('、')}</b></span> : null}
      </div>
      <PageReview id={id} kind={info?.kind} pageInfo={pageRows} disabled={submitting} dirty={text !== saved} onBusyChange={setRerunning} onUpdated={result => {
        setText(result.sourceText); setSaved(result.sourceText);
        setInfo(current => {
          const merged = new Map(normalizePageInfo({ ...current, pages: current?.pages ?? splitSource(result.sourceText).pages.length }).map(page => [page.page, page] as const));
          for (const page of result.pages) merged.set(page.page, page);
          const rows = [...merged.values()].sort((a, b) => a.page - b.page);
          return { ...current, kind: current?.kind ?? 'pdf', pages: rows[rows.length - 1]?.page ?? rows.length, ocrPages: result.ocrPages, failedPages: result.failedPages, pageInfo: rows };
        });
        setStale(result.staleScenes.length ? `第 ${[...new Set(result.staleScenes.map(scene => scene.sourcePage))].join('、')} 页对应的 ${result.staleScenes.length} 个场景仍使用旧内容，请重新生成分镜后再导出。` : '');
      }} />
      {stale && <p className="tools-warning" role="status">{stale}</p>}
      {pages.length > 0 && <StructureReview pages={pages} pageInfo={pageRows} disabled={busy} onJump={index => { setActive(index); setView('page'); }} />}
      {markersLost && <p className="hint" role="status">未检测到分页标记，正文将作为单页处理。</p>}
      {pages.length > 0 && <>
        <div className="v11-row source-nav">
          <button className="button subtle" disabled={busy || index === 0} onClick={() => setActive(index - 1)}>上一页</button>
          <select className="input" disabled={busy} value={index} onChange={e => setActive(Number(e.target.value))}>{pages.map((page, i) => <option key={page.label + i} value={i}>{page.label.replace(/^##\s*/, '')}</option>)}</select>
          <button className="button subtle" disabled={busy || index >= pages.length - 1} onClick={() => setActive(index + 1)}>下一页</button>
          <span className="hint">第 {index + 1} / {pages.length} 页</span>
          <div className="tabs"><button className={view === 'page' ? 'active' : ''} onClick={() => setView('page')}>渲染预览</button><button className={view === 'raw' ? 'active' : ''} onClick={() => setView('raw')}>只读原文</button></div>
        </div>
        {view === 'page'
          ? <div className="v11-row source-pane"><div className="source-preview">{renderPage(current?.body.join('\n') ?? '')}</div><textarea aria-label={`第 ${index + 1} 页正文`} className="input source-editor" value={current?.body.join('\n') ?? ''} onChange={e => updateBody(e.target.value)} disabled={busy} /></div>
          : <pre className="source-raw">{current?.body.join('\n')}</pre>}
      </>}
      {!pages.length && <textarea aria-label="抽取正文" className="input" style={{ minHeight: 400 }} value={text} onChange={e => setText(e.target.value)} disabled={busy} />}
    </>}
    <button className="button primary" disabled={busy || loading || text.trim().length < 30} onClick={async () => { setBusy(true); setError(''); try { await json(await fetch(`/api/projects/${id}/source`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }) })); onContinue(); } catch (error) { setError(String(error)); } finally { setBusy(false); } }}>{busy ? '提交中…' : '使用此正文生成分镜'}</button>
    <ReimportModal projectId={id} open={reimportOpen} onClose={() => setReimportOpen(false)} onReplaced={info => void handleReplaced(info)} /></section>;
}

const restoreStepLabels: Record<string, string> = { read: '读取备份', validate: '校验备份', files: '写入文件', database: '写入数据' };
export function RestoreProject() {
  const [failure, setFailure] = useState<{ step: string; message: string; missing: string[] } | null>(null), [busy, setBusy] = useState(false);
  async function submit(file: File) {
    setBusy(true); setFailure(null);
    try {
      const response = await confirmFetch('/api/backups/restore', { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: file }, message => window.confirm(`${message}\n${file.name}`));
      if (!response.ok) {
        const data = await response.json().catch(() => ({})) as { error?: string; step?: string; missing?: string[] };
        setFailure({ step: data.step ?? '', message: data.error ?? '恢复失败', missing: data.missing ?? [] });
        setBusy(false);
        return;
      }
      const result = await response.json() as { id: string };
      location.assign(`/project/${result.id}`);
    } catch (error) {
      setFailure({ step: '', message: error instanceof Error ? error.message : '恢复失败', missing: [] });
      setBusy(false);
    }
  }
  return (
    <label className="button subtle file-picker">
      {busy ? '正在恢复…' : failure ? '重试恢复' : '恢复项目包'}
      <input aria-label="选择项目备份包" type="file" accept=".m2v" disabled={busy} onChange={e => { const file = e.target.files?.[0]; e.target.value = ''; if (file) void submit(file); }} />
      {failure && (
        <span role="alert" className="restore-failure">
          {failure.step ? `${restoreStepLabels[failure.step] ?? failure.step}失败：` : ''}{failure.message}
          {failure.missing.length > 0 ? `（缺少 ${failure.missing.join('、')}）` : ''}
          {' · 原项目未改动，可重试'}
        </span>
      )}
    </label>
  );
}
