/**
 * #345 统一质量审核与局部修复引擎。
 *
 * - 归一化：六类现有检查器（preflight/字幕/音频+音画同步/视觉+黑屏/读音）+ 内容匹配（LLM）
 *   的原生 issue/finding → 统一 QualityFinding（code/证据/建议原样保留，不改写不丢信息）。
 * - 三态诚实：checker 不可用（LLM 失败、#371 未就绪、证据缺失）→ status='unknown'，
 *   绝不假报通过；checkerVersions 记录各检查器版本/可用性。
 * - 修复流水线：修复前**磁盘快照**（storyboardJson + 受影响文件）→ 定向执行 → 复审 →
 *   **新增任何 error → 真回滚**（还原快照，fs 与数据一并恢复）→ 重试至 maxRetries →
 *   fixed / manual_needed / failed / unknown / skipped 如实报告。
 * - 定向修复只允许 executors 改命中位置；回滚按整份快照恢复，不做口头回滚。
 */
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';

// ────────────────────────────── 契约类型 ──────────────────────────────

export const QUALITY_CHECKERS = ['subtitle', 'pronunciation', 'av-sync', 'asset', 'black-frame', 'audio', 'content-match'] as const;
export type QualityChecker = (typeof QUALITY_CHECKERS)[number];

export const QUALITY_FIX_ACTIONS = ['regenerate_audio', 'regenerate_scene', 'visual_auto_fix', 'pronunciation_substitute', 'manual', 'none'] as const;
export type QualityFixAction = (typeof QUALITY_FIX_ACTIONS)[number];

export type QualityStatus = 'open' | 'fixed' | 'manual_needed' | 'failed' | 'unknown' | 'skipped';

export type QualityFinding = {
  /** 稳定去重键：`${checker}:${code}:${sceneId}:${cueIndex/frame ?? '-'}`。 */
  key: string;
  checker: QualityChecker;
  code: string;
  severity: 'error' | 'warning' | 'info';
  location: { sceneId?: string; beatId?: string; cueIndex?: number; frame?: number };
  evidence: string;
  fixSuggestion: string;
  fixAction: QualityFixAction;
  status: QualityStatus;
};

export type QualityReport = {
  phase: 'preflight' | 'post-render';
  findings: QualityFinding[];
  summary: { errors: number; warnings: number; infos: number; open: number; fixed: number; manualNeeded: number; failed: number; unknown: number; skipped: number };
  checkerVersions: Record<string, string>;
  notes: string[];
  generatedAt: string;
};

export function findingKey(checker: string, code: string, sceneId?: string, tail?: number | string): string {
  return `${checker}:${code}:${sceneId ?? '-'}:${tail ?? '-'}`;
}

function makeFinding(input: Omit<QualityFinding, 'key' | 'status'> & { status?: QualityStatus }): QualityFinding {
  return {
    key: findingKey(input.checker, input.code, input.location.sceneId, input.location.cueIndex ?? input.location.frame ?? input.location.beatId),
    status: 'open',
    ...input,
  };
}

/** 归一化 + 去重（同 key 保留首个）+ 汇总。 */
export function buildReport(input: {
  phase: 'preflight' | 'post-render';
  findings: QualityFinding[];
  checkerVersions: Record<string, string>;
  notes?: string[];
}): QualityReport {
  const seen = new Set<string>();
  const findings: QualityFinding[] = [];
  for (const finding of input.findings) {
    if (seen.has(finding.key)) continue;
    seen.add(finding.key);
    findings.push(finding);
  }
  const count = (predicate: (finding: QualityFinding) => boolean) => findings.filter(predicate).length;
  return {
    phase: input.phase,
    findings,
    summary: {
      errors: count(f => f.severity === 'error'),
      warnings: count(f => f.severity === 'warning'),
      infos: count(f => f.severity === 'info'),
      open: count(f => f.status === 'open'),
      fixed: count(f => f.status === 'fixed'),
      manualNeeded: count(f => f.status === 'manual_needed'),
      failed: count(f => f.status === 'failed'),
      unknown: count(f => f.status === 'unknown'),
      skipped: count(f => f.status === 'skipped'),
    },
    checkerVersions: input.checkerVersions,
    notes: input.notes ?? [],
    generatedAt: new Date().toISOString(),
  };
}

// ────────────────────────────── 归一化器（纯） ──────────────────────────────

type PreflightIssueLike = {
  code: string; severity: string; message: string;
  sceneId?: string; sceneIndex?: number; cueIndex?: number; assetPath?: string; fix?: string;
};

const PREFLIGHT_CHECKER: Partial<Record<string, QualityChecker>> = {
  missing_file: 'asset', missing_image: 'asset', missing_bgm: 'asset',
  missing_audio: 'audio', empty_narration: 'audio', narration_too_long: 'audio',
  caption_overflow: 'subtitle', caption_overtime: 'subtitle', brand_logo_caption_conflict: 'subtitle',
  visual_density: 'subtitle', scene_too_short: 'subtitle', subtitles_off: 'subtitle',
};

export function fromPreflight(issues: PreflightIssueLike[]): QualityFinding[] {
  return issues.map(issue => {
    const checker = PREFLIGHT_CHECKER[issue.code] ?? 'asset';
    const manual = issue.fix === 'open_captions' || issue.fix === 'open_assets' || issue.fix === 'upload_asset' || issue.fix === 'open_render' || issue.fix === 'open_layout';
    return makeFinding({
      checker,
      code: issue.code,
      severity: issue.severity === 'error' ? 'error' : issue.severity === 'warning' ? 'warning' : 'info',
      location: { ...(issue.sceneId ? { sceneId: issue.sceneId } : {}), ...(issue.cueIndex !== undefined ? { cueIndex: issue.cueIndex } : {}) },
      evidence: issue.message,
      fixSuggestion: manual ? '需在页面手动处理（' + (issue.fix ?? '人工') + '）' : '可自动修复',
      fixAction: manual ? 'manual' : issue.code === 'missing_audio' || issue.code === 'empty_narration' ? 'regenerate_audio' : 'regenerate_scene',
      status: 'open',
    });
  });
}

type QcIssueLike = { code: string; severity: string; message?: string; scene?: { id: string }; index?: number; fix?: string; cueIndex?: number };

const QC_KIND: Partial<Record<string, QualityChecker>> = {
  audio_missing: 'audio', audio_silent: 'audio', audio_too_short: 'audio', bgm_missing: 'audio',
  audio_duration_mismatch: 'av-sync',
  subtitle_too_long: 'subtitle', subtitle_too_short: 'subtitle', subtitle_overlap: 'subtitle',
  subtitle_out_of_scene: 'subtitle', subtitle_empty: 'subtitle', scene_too_short: 'subtitle',
  render_failed: 'asset',
};

export function fromQcIssues(issues: QcIssueLike[]): QualityFinding[] {
  return issues.map(issue => {
    const checker = QC_KIND[issue.code] ?? 'audio';
    const auto = issue.fix === 'regenerate_audio';
    return makeFinding({
      checker,
      code: issue.code,
      severity: issue.severity === 'error' ? 'error' : 'warning',
      location: { ...(issue.scene?.id ? { sceneId: issue.scene.id } : {}), ...(issue.cueIndex !== undefined ? { cueIndex: issue.cueIndex } : {}) },
      evidence: issue.message ?? `${issue.code}（${checker} 检查器检出）`,
      fixSuggestion: auto ? '重新合成该场景语音' : issue.fix === 'audition_audio' ? '核对音频与场景时长，必要时重新合成' : '需在页面手动处理',
      fixAction: auto ? 'regenerate_audio' : issue.fix === 'audition_audio' ? 'regenerate_audio' : 'manual',
      status: 'open',
    });
  });
}

type VisualFindingLike = {
  code: string; severity: string; message: string; fixable: boolean;
  location: { sceneId: string; beatId?: string; frame?: number; screenshotPath?: string };
};

const VISUAL_FIXABLE: Partial<Record<string, QualityFixAction>> = {
  'density-over-budget': 'visual_auto_fix', 'render-overflow': 'visual_auto_fix', 'font-too-small': 'visual_auto_fix',
  'text-collision': 'visual_auto_fix', 'low-contrast': 'visual_auto_fix', 'empty-frame': 'regenerate_scene',
  'black-frame': 'regenerate_scene', 'sudden-change': 'visual_auto_fix', 'subtitle-beat-timeout': 'visual_auto_fix',
  'missing-beat-content': 'regenerate_scene', 'table-staging-incomplete': 'visual_auto_fix',
  'caption-safe-area': 'visual_auto_fix', 'logo-safe-area': 'visual_auto_fix', 'logo-collision': 'visual_auto_fix',
  'unmapped-motion-target': 'manual',
};

export function fromVisualReport(report: { findings: VisualFindingLike[] }): QualityFinding[] {
  return report.findings.map(finding => {
    const action = finding.fixable ? (VISUAL_FIXABLE[finding.code] ?? 'visual_auto_fix') : 'manual';
    const checker: QualityChecker = finding.code === 'black-frame' || finding.code === 'empty-frame' ? 'black-frame' : 'subtitle';
    return makeFinding({
      checker,
      code: finding.code,
      severity: finding.severity === 'error' ? 'error' : 'warning',
      location: { sceneId: finding.location.sceneId, ...(finding.location.beatId ? { beatId: finding.location.beatId } : {}), ...(finding.location.frame !== undefined ? { frame: finding.location.frame } : {}) },
      evidence: finding.location.screenshotPath ? `${finding.message}（证据帧 ${basename(finding.location.screenshotPath)}）` : finding.message,
      fixSuggestion: action === 'manual' ? '需在页面手动处理（检查器判定不可自动修复）' : '自动修复循环处理',
      fixAction: action,
      status: 'open',
    });
  });
}

type SceneLike = { id: string; title?: string; narration?: string; audioSrc?: string; pronunciationWarnings?: string[] };

/**
 * 读音检查（v1）：消费合成期落库的 pronunciationWarnings（含 #336 toneChecks 文案）。
 * #371 音素级未就绪 → checkerVersions 标 unavailable，**不写「已检测」**。
 */
export function fromPronunciationScenes(scenes: SceneLike[]): { findings: QualityFinding[]; hasAudio: boolean } {
  const findings: QualityFinding[] = [];
  let hasAudio = false;
  for (const scene of scenes) {
    if (scene.audioSrc) hasAudio = true;
    for (const warning of scene.pronunciationWarnings ?? []) {
      findings.push(makeFinding({
        checker: 'pronunciation',
        code: 'pronunciation_warning',
        severity: 'warning',
        location: { sceneId: scene.id },
        evidence: warning,
        fixSuggestion: '重新合成该场景语音（同音替字策略会自动应用）',
        fixAction: 'pronunciation_substitute',
        status: 'open',
      }));
    }
  }
  return { findings, hasAudio };
}

/** 内容匹配 checker 不可用 → 显式 unknown 条目（绝不假报通过）。 */
export function contentMatchUnknown(reason: string): QualityFinding[] {
  return [makeFinding({
    checker: 'content-match',
    code: 'content_match_unavailable',
    severity: 'info',
    location: {},
    evidence: reason,
    fixSuggestion: '内容匹配检查未执行（不可用即 unknown，不视为通过）',
    fixAction: 'none',
    status: 'unknown',
  })];
}

// ────────────────────────────── 磁盘快照与真回滚 ──────────────────────────────

export type QualitySnapshot = {
  dir: string;
  storyboardPath: string;
  hadStoryboard: boolean;
  files: Array<{ source: string; backup: string; existed: boolean }>;
};

/**
 * 修复前快照：storyboardJson + 受影响文件全部落盘（Chief 要求①：存盘可恢复，非口头回滚）。
 * 目录：snapshotRoot/<projectId>/<ts>/。
 */
export async function saveSnapshot(input: {
  snapshotRoot: string;
  projectId: string;
  storyboardJson: string | null;
  filePaths: string[];
}): Promise<QualitySnapshot> {
  const dir = join(input.snapshotRoot, input.projectId, String(Date.now()) + '-' + Math.random().toString(36).slice(2, 8));
  await mkdir(dir, { recursive: true });
  const storyboardPath = join(dir, 'storyboard.json');
  const hadStoryboard = input.storyboardJson !== null;
  if (input.storyboardJson !== null) await writeFile(storyboardPath, input.storyboardJson, 'utf8');
  const files: QualitySnapshot['files'] = [];
  for (const source of [...new Set(input.filePaths.filter(Boolean))]) {
    const backup = join(dir, `${files.length}-${basename(source)}`);
    let existed = false;
    try {
      await copyFile(source, backup);
      existed = true;
    } catch {
      existed = false; // 源文件不存在也记录：回滚时按「当时不存在」处理
    }
    files.push({ source, backup, existed });
  }
  return { dir, storyboardPath, hadStoryboard, files };
}

/** 真回滚：还原 storyboardJson 与全部快照文件（含「修复前不存在」的文件被删掉）。 */
export async function restoreSnapshot(snapshot: QualitySnapshot, writeStoryboard: (json: string) => Promise<void>): Promise<void> {
  if (snapshot.hadStoryboard) {
    const json = await readFile(snapshot.storyboardPath, 'utf8');
    await writeStoryboard(json);
  }
  const { rm } = await import('node:fs/promises');
  for (const file of snapshot.files) {
    if (file.existed) {
      await copyFile(file.backup, file.source);
    } else {
      await rm(file.source, { force: true });
    }
  }
}

// ────────────────────────────── 修复流水线 ──────────────────────────────

export type FixExecutor = (finding: QualityFinding) => Promise<void>;

export type FixAttemptResult = {
  key: string;
  status: QualityStatus;
  attempts: number;
  evidence: string;
};

export type RunFixInput = {
  projectId: string;
  snapshotRoot: string;
  /** 修复前基线报告（去重后的 error key 集合用于「新增 error」判定）。 */
  baseline: QualityReport;
  /** 待修 findings（只处理 status='open' 且 fixAction 可执行的）。 */
  targets: QualityFinding[];
  /** 每个 fixAction 的执行器（注入式；测试用假执行器，生产接 regenerateScene/voice 等）。 */
  executors: Partial<Record<QualityFixAction, FixExecutor>>;
  /** 复审：修复后重新跑全量 audit（注入）。 */
  recheck: () => Promise<QualityReport>;
  /** 把快照里的 storyboardJson 写回存储（注入；生产=db 落库）。 */
  writeStoryboard: (json: string) => Promise<void>;
  /** 取**当前** storyboardJson（每次修复前调用，快照必须反映上一次修复后的真实状态）。 */
  getStoryboardJson: () => Promise<string | null>;
  /** 受影响文件路径收集器（修复会写到的文件；回滚按整份快照恢复）。 */
  collectFiles: (finding: QualityFinding) => string[];
  maxRetries?: number;
};

/**
 * 修复流水线（Chief 三要求落地）：
 * ① 每次修复前磁盘快照；复审出现**任何新增 error key** → `restoreSnapshot` 真还原 → failed；
 * ② 未清零且可重试 → 重试至 maxRetries（默认 2），耗尽 failed；
 * ③ manual/none → manual_needed/skipped；执行器抛错 → failed（先回滚再报错）。
 * 定向性由 executors 保证（只动命中位置），回滚按整份快照恢复。
 */
export async function runQualityFix(input: RunFixInput): Promise<{ results: FixAttemptResult[]; finalReport: QualityReport }> {
  const maxRetries = Math.max(1, input.maxRetries ?? 2);
  const baselineErrors = new Set(input.baseline.findings.filter(f => f.severity === 'error').map(f => f.key));
  const results: FixAttemptResult[] = [];

  for (const finding of input.targets) {
    if (finding.status !== 'open') continue;
    if (finding.fixAction === 'none') {
      results.push({ key: finding.key, status: 'skipped', attempts: 0, evidence: '该条无需修复（none）' });
      continue;
    }
    if (finding.fixAction === 'manual') {
      results.push({ key: finding.key, status: 'manual_needed', attempts: 0, evidence: finding.fixSuggestion });
      continue;
    }
    const executor = input.executors[finding.fixAction];
    if (!executor) {
      results.push({ key: finding.key, status: 'manual_needed', attempts: 0, evidence: `fixAction=${finding.fixAction} 无可用执行器（如实报告，不假装已修）` });
      continue;
    }

    let attempt = 0;
    let finalStatus: QualityStatus = 'failed';
    let evidence = '';
    while (attempt < maxRetries) {
      attempt += 1;
      const snapshot = await saveSnapshot({
        snapshotRoot: input.snapshotRoot,
        projectId: input.projectId,
        storyboardJson: await input.getStoryboardJson(),
        filePaths: input.collectFiles(finding),
      });
      try {
        await executor(finding);
      } catch (error) {
        // 执行器中途失败：先真回滚再报错，不留半成品。
        await restoreSnapshot(snapshot, input.writeStoryboard).catch(() => {});
        finalStatus = 'failed';
        evidence = `第 ${attempt} 次执行失败已回滚：${error instanceof Error ? error.message : String(error)}`;
        break;
      }

      const recheck = await input.recheck();
      const recheckErrors = new Set(recheck.findings.filter(f => f.severity === 'error').map(f => f.key));
      const newErrors = [...recheckErrors].filter(key => !baselineErrors.has(key));
      if (newErrors.length > 0) {
        // Chief 要求①：复审新增任何 error → 真回滚到快照（fs + storyboard 一并还原）。
        await restoreSnapshot(snapshot, input.writeStoryboard);
        finalStatus = 'failed';
        evidence = `第 ${attempt} 次复审出现新增 error（${newErrors.join('、')}），已回滚到修复前快照`;
        break;
      }
      const stillThere = recheck.findings.some(f => f.key === finding.key && f.status === 'open');
      if (!stillThere) {
        finalStatus = 'fixed';
        evidence = `第 ${attempt} 次修复后复审清零`;
        break;
      }
      evidence = `第 ${attempt} 次修复后该 finding 仍在（未新增 error）`;
      if (attempt >= maxRetries) {
        finalStatus = 'failed';
        evidence = `重试 ${attempt}/${maxRetries} 次耗尽，finding 仍在：${finding.evidence}`;
      }
    }
    results.push({ key: finding.key, status: finalStatus, attempts: attempt, evidence });
  }

  const finalReport = await input.recheck();
  // 把修复结果回填进最终报告（复审报告的 status 是 fresh open，按 results 覆盖）。
  for (const result of results) {
    const target = finalReport.findings.find(f => f.key === result.key);
    if (target && result.status !== 'fixed') target.status = result.status;
    else if (target && result.status === 'fixed') {
      // 已清零的 finding 不在复审结果里——保持缺席即修复成功，无需回填。
    }
  }
  const count = (predicate: (f: QualityFinding) => boolean) => finalReport.findings.filter(predicate).length;
  finalReport.summary = {
    errors: count(f => f.severity === 'error'),
    warnings: count(f => f.severity === 'warning'),
    infos: count(f => f.severity === 'info'),
    open: count(f => f.status === 'open'),
    fixed: count(f => f.status === 'fixed'),
    manualNeeded: count(f => f.status === 'manual_needed'),
    failed: count(f => f.status === 'failed'),
    unknown: count(f => f.status === 'unknown'),
    skipped: count(f => f.status === 'skipped'),
  };
  finalReport.notes = [...finalReport.notes, `本次修复：${results.filter(r => r.status === 'fixed').length} 成功 / ${results.filter(r => r.status === 'failed').length} 失败 / ${results.filter(r => r.status === 'manual_needed').length} 需手动`];
  return { results, finalReport };
}
