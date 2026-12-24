/**
 * #345 质量审核服务层：把现有检查器接到统一引擎（IO 部分）。
 *
 * - 审核：projectPreflight + checkSubtitles + checkAudio(ffprobe) + visualQualityAudit +
 *   读音（合成期 warnings，音素级 #371 未就绪标 unavailable）+ 内容匹配（LLM，失败→unknown）。
 * - 修复执行器：regenerate_scene→pipeline.regenerateScene；regenerate_audio/
 *   pronunciation_substitute→voice/generate 路由（单场景 force）；visual_auto_fix→autoFixVisualQuality。
 * - 预算：内容匹配 LLM 调用带 billing（#347 挂账），超限 BudgetExceededError → unknown 不假报。
 */
import { resolve } from 'node:path';
import { db } from './db';
import { StoryboardSchema, autoFixVisualQuality, visualQualityAudit, type Storyboard } from '@m2v/schema';
import { checkAudio, checkSubtitles } from '@m2v/video/qc';
import { measureAudioSource, measureSceneAudio } from './audio-qc';
import { projectPreflight } from './preflight-server';
import { createLlmGateway } from './llm/gateway';
import { readLlmConfig } from './llm/config';
import { regenerateScene } from './pipeline';
import { POST as voiceGeneratePost } from '@/app/api/projects/[id]/voice/generate/route';
import { NotFoundError } from './cost-ledger';
import {
  buildReport, contentMatchUnknown, fromPronunciationScenes, fromPreflight, fromQcIssues,
  fromVisualReport, runQualityFix,
  type FixAttemptResult, type QualityFinding, type QualityReport,
} from './quality-audit';

export class QualityRequestError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = 'QualityRequestError';
    this.code = code;
    this.status = status;
  }
}

type Loaded = { board: Storyboard };

async function loadBoard(projectId: string): Promise<Loaded> {
  const project = await db.project.findUnique({ where: { id: projectId }, select: { storyboardJson: true } });
  if (!project) throw new NotFoundError();
  if (!project.storyboardJson) throw new QualityRequestError('storyboard_missing', '请先生成并保存分镜');
  return { board: StoryboardSchema.parse(JSON.parse(project.storyboardJson)) };
}

// ────────────────────────────── 内容匹配（LLM） ──────────────────────────────

type ContentVerdict = { sceneId: string; match: boolean; reason: string };

/**
 * 内容匹配检查：旁白语义 vs 场景内容，一次 LLM 调用拿全量判定。
 * 任何失败（模型不可用/预算超限/超时）→ 抛给调用方转 unknown，绝不假报通过。
 * severity 用 warning：LLM 判定波动不应触发「新增 error 回滚」。
 */
async function runContentMatch(projectId: string, board: Storyboard): Promise<QualityFinding[]> {
  const config = readLlmConfig();
  const gateway = createLlmGateway(config);
  const scenes = board.scenes.map(scene => ({
    id: scene.id,
    title: scene.title ?? '',
    narration: (scene as { narration?: string }).narration ?? '',
    type: scene.type,
  }));
  const result = await gateway.generate<{ scenes: ContentVerdict[] }>({
    task: 'regenerate',
    model: config.defaultModel,
    messages: [
      { role: 'system', content: '你是视频质量审核员。判断每个场景的旁白与场景标题/类型是否内容匹配（跑题=不匹配）。只输出 JSON。' },
      { role: 'user', content: JSON.stringify({ scenes }) },
    ],
    schema: {
      type: 'object',
      properties: {
        scenes: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              sceneId: { type: 'string' },
              match: { type: 'boolean' },
              reason: { type: 'string' },
            },
            required: ['sceneId', 'match', 'reason'],
          },
        },
      },
      required: ['scenes'],
    },
    timeoutMs: 120_000,
    billing: { projectId, stage: 'quality-audit' },
  });
  const verdicts = result.parsed?.scenes;
  if (!Array.isArray(verdicts)) throw new Error('内容匹配返回结构不符合契约');
  const findings: QualityFinding[] = [];
  for (const verdict of verdicts) {
    if (verdict.match) continue;
    findings.push({
      key: `content-match:content_mismatch:${verdict.sceneId}:-`,
      checker: 'content-match',
      code: 'content_mismatch',
      severity: 'warning',
      location: { sceneId: verdict.sceneId },
      evidence: verdict.reason,
      fixSuggestion: '重新生成该场景（regenerate_scene）或人工改写旁白',
      fixAction: 'regenerate_scene',
      status: 'open',
    });
  }
  return findings;
}

// ────────────────────────────── 审核 ──────────────────────────────

export async function runProjectAudit(projectId: string, phase: 'preflight' | 'post-render'): Promise<QualityReport> {
  const { board } = await loadBoard(projectId);
  const findings: QualityFinding[] = [];
  const checkerVersions: Record<string, string> = {};
  const notes: string[] = [];

  // 素材缺失 + 字幕/旁白/密度（preflight 全量）
  const pre = await projectPreflight(projectId, 'full');
  if (pre?.result && Array.isArray((pre.result as { issues?: unknown[] }).issues)) {
    findings.push(...fromPreflight((pre.result as { issues: Parameters<typeof fromPreflight>[0] }).issues));
    checkerVersions.preflight = 'projectPreflight(full)';
  } else {
    checkerVersions.preflight = 'unavailable（分镜或素材状态不可读）';
    notes.push('preflight 检查不可用：素材缺失维未执行（unavailable，不视为通过）');
  }

  // 字幕 QC
  findings.push(...fromQcIssues(checkSubtitles(board).issues));
  checkerVersions.subtitle = '@m2v/video/qc checkSubtitles';

  // 音频 + 音画同步（ffprobe 实测）
  try {
    const probes = await measureSceneAudio(board.scenes.map(scene => ({ id: scene.id, audioSrc: scene.audioSrc })));
    const bgmProbe = board.bgmSrc ? await measureAudioSource(board.bgmSrc) : undefined;
    findings.push(...fromQcIssues(checkAudio(board, probes, bgmProbe).issues));
    checkerVersions.audio = 'checkAudio + ffprobe 实测';
  } catch (error) {
    checkerVersions.audio = 'unavailable（ffprobe 不可用）';
    notes.push(`音频检查不可用：${error instanceof Error ? error.message : String(error)}（unavailable，不视为通过）`);
  }

  // 视觉/黑屏（静态判定；渲染帧证据未接入 → 如实注明）
  findings.push(...fromVisualReport(visualQualityAudit(board, { phase })));
  checkerVersions['visual-render'] = phase === 'post-render'
    ? 'visualQualityAudit 静态判定（renderEvidence 未接入：worker 帧证据维 unavailable）'
    : 'visualQualityAudit 静态判定';
  if (phase === 'post-render') {
    notes.push('渲染帧证据未接入：黑屏/空帧仅静态判定，帧证据维 unavailable（不视为已检测）');
  }

  // 读音：合成期 warnings；音素级 #371 未就绪
  const pronunciation = fromPronunciationScenes(board.scenes);
  findings.push(...pronunciation.findings);
  checkerVersions.pronunciation = 'synthesis-warnings（音素级 unavailable — #371 未就绪）';
  notes.push('读音维仅基于合成期警告；音素级检测未就绪（#371），未检出 ≠ 已检测');

  // 内容匹配（LLM；失败 → unknown 显式条目）
  try {
    const model = readLlmConfig();
    findings.push(...await runContentMatch(projectId, board));
    checkerVersions['content-match'] = `llm(${model.defaultProviderId}/${model.defaultModel})`;
  } catch (error) {
    findings.push(...contentMatchUnknown(`内容匹配 LLM 检查不可用：${error instanceof Error ? error.message : String(error)}`));
    checkerVersions['content-match'] = 'unavailable（LLM 调用失败，含预算超限/模型不可用）';
  }

  return buildReport({ phase, findings, checkerVersions, notes });
}

// ────────────────────────────── 修复 ──────────────────────────────

function publicAudioPath(audioSrc: string | undefined): string | null {
  if (!audioSrc || !audioSrc.startsWith('/')) return null;
  return resolve(process.cwd(), 'public', `.${audioSrc}`);
}

async function saveBoard(projectId: string, storyboard: Storyboard): Promise<void> {
  await db.project.update({
    where: { id: projectId },
    data: { storyboardJson: JSON.stringify(storyboard), revision: { increment: 1 } },
  });
}

async function voiceRegenerate(projectId: string, sceneId: string): Promise<void> {
  const request = new Request(`http://local/api/projects/${projectId}/voice/generate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sceneId, force: true }),
  });
  const response = await voiceGeneratePost(request, { params: Promise.resolve({ id: projectId }) });
  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { error?: string };
    throw new Error(body.error ?? `语音生成失败（HTTP ${response.status}）`);
  }
}

export type ProjectFixResult = { results: FixAttemptResult[]; report: QualityReport };

/**
 * 执行修复：基线审核 → 定向执行器 → 引擎流水线（快照/复审/真回滚/重试）。
 * findingKeys 必须全部命中基线报告，否则 400（不静默忽略）。
 */
export async function runProjectFix(
  projectId: string,
  findingKeys: string[],
  options: { phase?: 'preflight' | 'post-render'; maxRetries?: number } = {},
): Promise<ProjectFixResult> {
  if (!Array.isArray(findingKeys) || findingKeys.length === 0) {
    throw new QualityRequestError('invalid_fix_request', 'findingKeys 必须是非空数组');
  }
  const phase = options.phase === 'post-render' ? 'post-render' : 'preflight';
  const baseline = await runProjectAudit(projectId, phase);
  const byKey = new Map(baseline.findings.map(finding => [finding.key, finding]));
  const targets: QualityFinding[] = [];
  const missing: string[] = [];
  for (const key of findingKeys) {
    const finding = byKey.get(key);
    if (finding) targets.push(finding);
    else missing.push(key);
  }
  if (missing.length > 0) {
    throw new QualityRequestError('invalid_fix_request', `以下 finding 不在基线报告中：${missing.join('、')}`);
  }
  const { board } = await loadBoard(projectId);

  const executors = {
    regenerate_scene: async (finding: QualityFinding) => {
      if (!finding.location.sceneId) throw new Error('该 finding 无 sceneId，无法定向修复');
      await regenerateScene(projectId, finding.location.sceneId);
    },
    regenerate_audio: async (finding: QualityFinding) => {
      if (!finding.location.sceneId) throw new Error('该 finding 无 sceneId，无法定向修复');
      await voiceRegenerate(projectId, finding.location.sceneId);
    },
    pronunciation_substitute: async (finding: QualityFinding) => {
      if (!finding.location.sceneId) throw new Error('该 finding 无 sceneId，无法定向修复');
      await voiceRegenerate(projectId, finding.location.sceneId);
    },
    visual_auto_fix: async () => {
      const fresh = await loadBoard(projectId);
      const repaired = autoFixVisualQuality(fresh.board, { maxRounds: 2 });
      await saveBoard(projectId, repaired.storyboard);
    },
  };

  const outcome = await runQualityFix({
    projectId,
    snapshotRoot: resolve(process.cwd(), '../..', 'data', 'quality', 'backup'),
    baseline,
    targets,
    executors,
    recheck: () => runProjectAudit(projectId, phase),
    writeStoryboard: async json => {
      await db.project.update({ where: { id: projectId }, data: { storyboardJson: json, revision: { increment: 1 } } });
    },
    getStoryboardJson: async () => (await db.project.findUnique({ where: { id: projectId }, select: { storyboardJson: true } }))?.storyboardJson ?? null,
    collectFiles: finding => {
      if (finding.fixAction !== 'regenerate_audio' && finding.fixAction !== 'pronunciation_substitute') return [];
      const scene = board.scenes.find(item => item.id === finding.location.sceneId);
      const path = publicAudioPath(scene?.audioSrc);
      return path ? [path] : [];
    },
    ...(options.maxRetries !== undefined ? { maxRetries: options.maxRetries } : {}),
  });
  return { results: outcome.results, report: outcome.finalReport };
}
