/**
 * #370 DryRun 计划引擎（web 侧核心）：产出 `doc/V1.9.4_370_plan.schema.json` 定义的计划。
 *
 * 两条硬约束：
 * - **零副作用**：全部观测经 `readonlyDb` 只读代理（写方法在调用前抛错），不落文件、
 *   不发起收费调用；`sideEffectFree` 由测试断言（设计稿 §5）。
 * - **跨端同指纹**：`planFingerprint`/`canonicalJson` 与 `apps/mcp/src/dryrun.ts` 逐行镜像
 *   （QA 要求 Web 与 MCP 同输入 → 同 fingerprint；执行时 MCP 用同一算法重算比对）。
 *   任何一侧改动必须同步另一侧并按设计稿 §9 升 `planContractVersion`。
 */
import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { db } from './db';
import { readLocalLlmConfig } from './local-llm-config';
import { resolveSynthesisEngine } from './mimo-tts';
import { readProductionTemplates, validateTemplateDependencies } from './production-templates';

export const PLAN_CONTRACT_VERSION = '1.0.0';
/** 设计稿 §11 裁决①：与 #368 确认令牌同长。 */
export const PLAN_TTL_MS = 10 * 60_000;

export type PlanCapability = 'read' | 'export' | 'write' | 'execute' | 'delete';
export type WorkflowKind = 'auto-video' | 'batch' | 'template-apply' | 'review-resume';
export type DiagnosticCode =
  | 'missing_model' | 'missing_file' | 'missing_permission' | 'param_conflict'
  | 'unknown_dependency' | 'cyclic_dependency' | 'estimate_unknown'
  | 'plan_stale' | 'plan_expired' | 'plan_has_errors';

export type Estimate = { kind: 'time'; ms: number; basis: string } | { kind: 'unknown'; reason: string };
export type ArtifactRef = { type: string; name?: string; id?: string; projectId?: string; reason?: string; count?: number };
export type Diagnostic = { code: DiagnosticCode; message: string; stepId?: string };
export type PlanStep = {
  index: number;
  id: string;
  title: string;
  dependsOn: string[];
  capability: PlanCapability;
  action: { method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'; path: string; params: Record<string, unknown> };
  creates: ArtifactRef[];
  modifies: ArtifactRef[];
  reuses: ArtifactRef[];
  external: { kind: 'local-model' | 'online-api' | 'filesystem' | 'network'; target: string; charged: boolean }[];
  estimate: Estimate;
  risk: 'low' | 'medium' | 'high';
  unknown: string[];
};
export type PlanDiagnostics = {
  errors: Diagnostic[];
  warnings: Diagnostic[];
  missing: { models: string[]; files: string[]; permissions: string[] };
  conflicts: Diagnostic[];
  cycles: string[][];
};
export type DryRunPlan = {
  planContractVersion: string;
  fingerprint: string;
  issuedAt: string;
  expiresAt: string;
  workflow: { kind: WorkflowKind; version: string };
  inputs: Record<string, unknown>;
  stateDigest: string;
  steps: PlanStep[];
  diagnostics: PlanDiagnostics;
  sideEffectFree: true;
  maxCapability: PlanCapability;
};

/** Deterministic JSON：键排序、去 undefined（镜像 apps/mcp/src/dryrun.ts canonicalJson）。 */
export function canonicalJson(value: unknown): string {
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk);
    if (node && typeof node === 'object') {
      const source = node as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(source).sort()) {
        if (source[key] !== undefined) out[key] = walk(source[key]);
      }
      return out;
    }
    return node;
  };
  return JSON.stringify(walk(value));
}

/** 指纹只纳入「改变实际会做什么」的字段（镜像 dryrun.ts planFingerprint，含 capability）。 */
export function planFingerprint(plan: Pick<DryRunPlan, 'planContractVersion' | 'workflow' | 'inputs' | 'stateDigest' | 'steps'>): string {
  const core = {
    planContractVersion: plan.planContractVersion,
    workflow: plan.workflow,
    inputs: plan.inputs,
    stateDigest: plan.stateDigest,
    steps: (plan.steps ?? []).map(step => ({
      id: step.id,
      dependsOn: step.dependsOn,
      action: step.action,
      creates: step.creates,
      modifies: step.modifies,
      reuses: step.reuses,
      external: step.external,
      estimate: step.estimate,
      risk: step.risk,
      capability: step.capability,
    })),
  };
  return `sha256:${createHash('sha256').update(canonicalJson(core), 'utf8').digest('hex')}`;
}

// ── 只读代理：结构上封死写操作（与 MCP 侧 HTTP 白名单同一思路） ────────────────

const READ_PREFIXES = ['find', 'count', 'groupBy', 'aggregate'];

/** Prisma 只读代理：find/count/groupBy/aggregate 放行，写方法与原生 SQL 调用前即抛错。 */
export function readonlyDb<T>(client: T): T {
  const guard = (fn: (...args: unknown[]) => unknown, name: string) => (...args: unknown[]) => {
    if (name === '$disconnect') return fn(...args);
    if (name.startsWith('$')) throw new Error(`DryRun 预览禁止调用 ${name}`);
    if (!READ_PREFIXES.some(prefix => name.startsWith(prefix))) throw new Error(`DryRun 预览禁止调用写方法 ${name}`);
    return fn(...args);
  };
  const wrapDelegate = (delegate: object) => new Proxy(delegate, {
    get(target, method) {
      if (typeof method === 'symbol') return Reflect.get(target, method, target);
      const value = Reflect.get(target, method, target) as unknown;
      if (typeof value === 'function') return guard((value as (...args: unknown[]) => unknown).bind(target), method);
      return value;
    },
  });
  return new Proxy(client as object, {
    get(target, prop) {
      if (typeof prop === 'symbol') return Reflect.get(target, prop, target);
      const value = Reflect.get(target, prop, target) as unknown;
      if (typeof value === 'function') return guard((value as (...args: unknown[]) => unknown).bind(target), prop);
      if (value && typeof value === 'object') return wrapDelegate(value);
      return value;
    },
  }) as T;
}

// ── 只读观测（设计稿 §4.2 stateDigest 素材，先快后调） ─────────────────────────

export type StateObservation = {
  projectRevision: number | null;
  existingArtifacts: { scenes: number; withAudio: number } | null;
  modelAvailability: { f5: boolean; mimo: boolean; ollama: boolean };
  templateVersion: number | null;
};

const rdb = readonlyDb(db);

async function f5ModelPresent(): Promise<boolean> {
  const dir = resolve(process.cwd(), '../..', 'data', 'models', 'f5-tts', 'F5TTS_v1_Base');
  for (const name of ['model_1250000.safetensors', 'vocab.txt']) {
    try { await stat(resolve(dir, name)); } catch { return false; }
  }
  return true;
}

/** 本地 Ollama 只读探测（免费、毫秒级）；离线时如实报缺，不伪造可用（设计稿 §10）。 */
async function ollamaReachable(): Promise<boolean> {
  try {
    const response = await fetch(`${readLocalLlmConfig().baseUrl}/api/tags`, { signal: AbortSignal.timeout(800) });
    return response.ok;
  } catch {
    return false;
  }
}

async function observeModels(): Promise<StateObservation['modelAvailability']> {
  const [f5, ollama] = await Promise.all([f5ModelPresent(), ollamaReachable()]);
  let mimo = false;
  try {
    mimo = (await resolveSynthesisEngine()).provider === 'mimo';
  } catch {
    // 选了在线但缺地址/Key：视为不可用（与 #468 的缺项语义一致）。
    mimo = false;
  }
  return { f5, mimo, ollama };
}

async function observeState(projectId: string | undefined, templateId: string | undefined): Promise<StateObservation> {
  const [modelAvailability, project, templates] = await Promise.all([
    observeModels(),
    projectId ? rdb.project.findUnique({ where: { id: projectId }, select: { revision: true } }) : Promise.resolve(null),
    templateId ? readProductionTemplates() : Promise.resolve([]),
  ]);
  let existingArtifacts: StateObservation['existingArtifacts'] = null;
  if (projectId && project) {
    const [scenes, withAudio] = await Promise.all([
      rdb.scene.count({ where: { projectId } }),
      rdb.scene.count({ where: { projectId, audioPath: { not: null } } }),
    ]);
    existingArtifacts = { scenes, withAudio };
  }
  const template = templateId ? templates.find(item => item.id === templateId) : undefined;
  return {
    projectRevision: project ? project.revision : null,
    existingArtifacts,
    modelAvailability,
    templateVersion: template ? template.templateVersion : null,
  };
}

/** 近 30 个同类已完成任务的中位耗时；没有样本就 unknown，绝不给假数字（设计稿 §3.3）。 */
async function medianEstimate(kind: 'tts' | 'render', label: string): Promise<Estimate> {
  const rows = await rdb.job.findMany({
    where: { kind, status: 'completed', startedAt: { not: null } },
    orderBy: { updatedAt: 'desc' },
    take: 30,
    select: { startedAt: true, updatedAt: true },
  });
  const durations = rows
    .map(row => row.updatedAt.getTime() - (row.startedAt?.getTime() ?? 0))
    .filter(ms => ms > 0)
    .sort((a, b) => a - b);
  if (!durations.length) return { kind: 'unknown', reason: `无最近${label}任务样本，预览不给假数字` };
  const middle = durations.length % 2
    ? durations[(durations.length - 1) / 2]
    : Math.round((durations[durations.length / 2 - 1] + durations[durations.length / 2]) / 2);
  return { kind: 'time', ms: middle, basis: `近 ${durations.length} 个同类任务中位数` };
}

const CAP_RANK: Record<PlanCapability, number> = { read: 0, export: 1, write: 2, execute: 3, delete: 4 };

export function maxCapabilityOf(steps: PlanStep[]): PlanCapability {
  return steps.reduce((best, step) => (CAP_RANK[step.capability] > CAP_RANK[best] ? step.capability : best), 'read' as PlanCapability);
}

/** 依赖校验：悬空引用 → unknown_dependency；Kahn 拓扑不成 → cyclic_dependency（设计稿 §6）。 */
export function dependencyDiagnostics(steps: PlanStep[]): { errors: Diagnostic[]; cycles: string[][] } {
  const errors: Diagnostic[] = [];
  const ids = new Set(steps.map(step => step.id));
  for (const step of steps) {
    for (const dep of step.dependsOn) {
      if (!ids.has(dep)) errors.push({ code: 'unknown_dependency', message: `步骤「${step.id}」依赖了不存在的步骤「${dep}」`, stepId: step.id });
    }
  }
  const indegree = new Map<string, number>(steps.map(step => [step.id, 0]));
  const outgoing = new Map<string, string[]>(steps.map(step => [step.id, []]));
  for (const step of steps) {
    for (const dep of step.dependsOn) {
      if (!ids.has(dep)) continue;
      indegree.set(step.id, (indegree.get(step.id) ?? 0) + 1);
      outgoing.get(dep)!.push(step.id);
    }
  }
  const queue = steps.filter(step => (indegree.get(step.id) ?? 0) === 0).map(step => step.id);
  let visited = 0;
  while (queue.length) {
    const id = queue.shift()!;
    visited += 1;
    for (const next of outgoing.get(id) ?? []) {
      indegree.set(next, (indegree.get(next) ?? 1) - 1);
      if (indegree.get(next) === 0) queue.push(next);
    }
  }
  const cycles: string[][] = [];
  if (visited !== steps.length && !errors.length) {
    // 还有环：把未消费的步骤原样列出（本引擎的构造器不产环，此分支是契约兜底）。
    cycles.push(steps.filter(step => (indegree.get(step.id) ?? 0) > 0).map(step => step.id));
  }
  return { errors, cycles };
}

// ── 阶段表：五阶段口径镜像 apps/mcp/src/auto.ts buildAutoPlan（计划=执行的唯一描述） ──

type StageKey = 'source' | 'storyboard' | 'voice' | 'render' | 'export';
const STAGE_ORDER: StageKey[] = ['source', 'storyboard', 'voice', 'render', 'export'];
const STAGES: Record<StageKey, { title: string; method: PlanStep['action']['method']; path: string; capability: PlanCapability; risk: PlanStep['risk'] }> = {
  source: { title: '资料准备', method: 'POST', path: '/api/projects/{id}/source', capability: 'write', risk: 'low' },
  storyboard: { title: '分镜生成', method: 'POST', path: '/api/projects', capability: 'write', risk: 'low' },
  voice: { title: '场景语音', method: 'POST', path: '/api/projects/{id}/voice/generate', capability: 'execute', risk: 'medium' },
  render: { title: '视频渲染', method: 'POST', path: '/api/projects/{id}/render', capability: 'execute', risk: 'medium' },
  export: { title: '导出成品', method: 'GET', path: '/api/projects/{id}/exports', capability: 'export', risk: 'low' },
};
const STAGE_UNKNOWN: Record<string, string> = {
  source: '资料长度影响分析耗时，预览不探测',
  storyboard: '分镜生成耗时随章节规模与模型负载变化，预览不探测',
  export: '导出耗时取决于成片时长与编码，预览不探测',
};

async function stageEstimate(stage: StageKey): Promise<Estimate> {
  if (stage === 'render') return medianEstimate('render', '渲染');
  if (stage === 'voice') return medianEstimate('tts', '语音');
  return { kind: 'unknown', reason: STAGE_UNKNOWN[stage] };
}

function stageExternal(stage: StageKey, models: StateObservation['modelAvailability']): PlanStep['external'] {
  const llm = `ollama/${readLocalLlmConfig().model}`;
  switch (stage) {
    case 'source':
    case 'storyboard':
      return [{ kind: 'local-model', target: llm, charged: false }];
    case 'voice':
      return models.mimo
        ? [{ kind: 'online-api', target: 'mimo/mimo-v2.5-tts-voiceclone', charged: true }]
        : [{ kind: 'local-model', target: 'f5-tts', charged: false }];
    default:
      return [{ kind: 'filesystem', target: 'ffmpeg', charged: false }];
  }
}

/** auto-video / batch 单条链：与 #338 五阶段一致，plan 与执行永不说两套话。 */
async function buildStageChain(inputs: Record<string, unknown>, observation: StateObservation, prefix: string): Promise<PlanStep[]> {
  const name = typeof inputs.topic === 'string' && inputs.topic ? inputs.topic : '（由正文生成）';
  const paramsByStage: Record<StageKey, Record<string, unknown>> = {
    source: { projectId: `${prefix}<新建项目>`, source: inputs.source ?? 'text' },
    storyboard: { name, styleId: inputs.styleId, aspectRatio: inputs.aspectRatio, source: inputs.source ?? 'text' },
    voice: { projectId: `${prefix}<新建项目>` },
    render: { projectId: `${prefix}<新建项目>`, preset: 'full' },
    export: { projectId: `${prefix}<新建项目>` },
  };
  const steps: PlanStep[] = [];
  for (const [position, stage] of STAGE_ORDER.entries()) {
    const meta = STAGES[stage];
    const dependsOn = position === 0 ? [] : [`${prefix}${STAGE_ORDER[position - 1]}`];
    const reuses: ArtifactRef[] = [];
    if (stage === 'storyboard') reuses.push({ type: 'style', id: String(inputs.styleId ?? 'minimal-tech'), reason: '已有风格包，零成本' });
    if (stage === 'voice' && observation.existingArtifacts && observation.existingArtifacts.withAudio > 0) {
      reuses.push({ type: 'audio', count: observation.existingArtifacts.withAudio, reason: '已合成场景自动跳过，不重复扣费' });
    }
    if (stage === 'render') reuses.push({ type: 'render-asset', reason: '渲染片段按指纹复用（命中时零成本）' });
    steps.push({
      index: position + 1,
      id: `${prefix}${stage}`,
      title: meta.title,
      dependsOn,
      capability: meta.capability,
      action: { method: meta.method, path: meta.path, params: paramsByStage[stage] },
      creates: stage === 'storyboard' ? [{ type: 'project', name }] : [],
      modifies: stage === 'source' ? [{ type: 'source', projectId: `${prefix}<新建项目>` }]
        : stage === 'voice' ? [{ type: 'audio', projectId: `${prefix}<新建项目>`, reason: '场景配音' }]
        : stage === 'render' ? [{ type: 'video', projectId: `${prefix}<新建项目>`, reason: '渲染成片' }]
        : stage === 'export' ? [{ type: 'export', projectId: `${prefix}<新建项目>` }]
        : [],
      reuses,
      external: stageExternal(stage, observation.modelAvailability),
      estimate: await stageEstimate(stage),
      risk: meta.risk,
      unknown: stage === 'voice' && observation.modelAvailability.mimo
        ? ['在线克隆配额与网络抖动未探测']
        : STAGE_UNKNOWN[stage] ? [STAGE_UNKNOWN[stage]] : [],
    });
  }
  return steps;
}

/** template-apply：先只读校验方案，再应用（依赖缺失进诊断，与 #344 apply 的 422 同口径）。 */
async function buildTemplateApplySteps(inputs: Record<string, unknown>, observation: StateObservation): Promise<PlanStep[]> {
  const templateId = String(inputs.templateId);
  const projectId = String(inputs.projectId);
  const fileTarget = 'data/settings/production-templates.json';
  return [
    {
      index: 1, id: 'template-check', title: '校验制作方案', dependsOn: [], capability: 'read',
      action: { method: 'GET', path: '/api/settings/production-templates', params: { id: templateId } },
      creates: [], modifies: [], reuses: [],
      external: [{ kind: 'filesystem', target: fileTarget, charged: false }],
      estimate: { kind: 'unknown', reason: '本地 JSON 读取，毫秒级不建模' },
      risk: 'low', unknown: [],
    },
    {
      index: 2, id: 'template-apply', title: '应用制作方案', dependsOn: ['template-check'], capability: 'write',
      action: {
        method: 'POST', path: `/api/projects/${projectId}/production-template`,
        params: {
          templateId,
          ...(inputs.overrides ? { overrides: inputs.overrides } : {}),
          applyVoice: inputs.applyVoice ?? true,
          applyScenes: inputs.applyScenes ?? true,
          applyExport: inputs.applyExport ?? true,
        },
      },
      creates: [],
      modifies: [
        { type: 'project', projectId, reason: '项目级设置（比例/片头尾/BGM）' },
        { type: 'storyboard', projectId, reason: '字幕/转场/场景时序' },
        { type: 'audio', projectId, reason: '音色或语速变化会使旧配音与旧字幕失效' },
      ],
      reuses: observation.existingArtifacts && observation.existingArtifacts.withAudio > 0
        ? [{ type: 'audio', count: observation.existingArtifacts.withAudio, reason: '设置未变的场景保留原配音' }]
        : [],
      external: [{ kind: 'filesystem', target: fileTarget, charged: false }],
      estimate: { kind: 'unknown', reason: '单次配置写入，毫秒级不建模' },
      risk: 'low', unknown: [],
    },
  ];
}

/** review-resume：读状态 → 批准（批准即原子续跑，#342 定调）→ 恢复挂起任务。 */
function buildReviewResumeSteps(inputs: Record<string, unknown>): PlanStep[] {
  const projectId = String(inputs.projectId);
  return [
    {
      index: 1, id: 'review-status', title: '读取审核状态', dependsOn: [], capability: 'read',
      action: { method: 'GET', path: `/api/projects/${projectId}/review`, params: {} },
      creates: [], modifies: [], reuses: [],
      external: [{ kind: 'filesystem', target: '审核记录（数据库）', charged: false }],
      estimate: { kind: 'unknown', reason: '本地读取不建模' },
      risk: 'low', unknown: [],
    },
    {
      index: 2, id: 'review-approve', title: '批准并继续', dependsOn: ['review-status'], capability: 'write',
      action: { method: 'POST', path: `/api/projects/${projectId}/review`, params: { action: 'approve' } },
      creates: [], modifies: [{ type: 'review', projectId, reason: '审核记录与状态推进' }], reuses: [],
      external: [],
      estimate: { kind: 'unknown', reason: '人工审核耗时不可估' },
      risk: 'medium', unknown: ['拒绝与修改分支由执行时选择'],
    },
    {
      index: 3, id: 'pipeline-resume', title: '恢复挂起任务', dependsOn: ['review-approve'], capability: 'execute',
      action: { method: 'POST', path: '/api/jobs/{jobId}/resume', params: { jobId: '<挂起中的任务>' } },
      creates: [], modifies: [{ type: 'job', projectId, reason: '任务链从挂起处继续' }], reuses: [],
      external: [{ kind: 'filesystem', target: '任务队列', charged: false }],
      estimate: { kind: 'unknown', reason: '后续链路耗时取决于挂起位置' },
      risk: 'medium', unknown: ['挂起任务 id 执行时确定'],
    },
  ];
}

// ── 诊断组装（设计稿 §6：素材全部来自只读观测） ───────────────────────────────

function baseDiagnostics(steps: PlanStep[]): PlanDiagnostics {
  const dependency = dependencyDiagnostics(steps);
  return {
    errors: dependency.errors,
    warnings: [],
    missing: { models: [], files: [], permissions: [] },
    conflicts: [],
    cycles: dependency.cycles,
  };
}

async function enrichDiagnostics(
  kind: WorkflowKind,
  inputs: Record<string, unknown>,
  steps: PlanStep[],
  observation: StateObservation,
  diagnostics: PlanDiagnostics,
): Promise<void> {
  if (kind === 'auto-video' || kind === 'batch') {
    const { f5, mimo, ollama } = observation.modelAvailability;
    const storyboardStep = steps.find(step => step.id.endsWith('storyboard'));
    const voiceStep = steps.find(step => step.id.endsWith('voice'));
    if (storyboardStep && !ollama) {
      const target = `ollama/${readLocalLlmConfig().model}`;
      diagnostics.missing.models.push(target);
      diagnostics.errors.push({ code: 'missing_model', message: `未检测到本地模型 ${target}（Ollama 不可达）`, stepId: storyboardStep.id });
    }
    if (voiceStep && !f5 && !mimo) {
      diagnostics.missing.models.push('f5-tts / mimo');
      diagnostics.errors.push({ code: 'missing_model', message: '本地 F5 模型与 MiMo 在线克隆均不可用，语音步骤无法执行', stepId: voiceStep.id });
    }
  }
  if (kind === 'template-apply') {
    const templates = await readProductionTemplates();
    const template = templates.find(item => item.id === String(inputs.templateId));
    if (!template) {
      // 路由层先做 404；此处兜底为阻断错误，绝不假装可执行。
      diagnostics.errors.push({ code: 'missing_file', message: '找不到这个制作方案，可能已被删除', stepId: 'template-check' });
      return;
    }
    const checkVoice = inputs.applyVoice !== false;
    for (const item of await validateTemplateDependencies(template, { checkVoice })) {
      if (item.field === 'model') {
        diagnostics.missing.models.push(item.message);
        diagnostics.errors.push({ code: 'missing_model', message: item.message, stepId: 'template-apply' });
      } else {
        diagnostics.missing.files.push(item.message);
        diagnostics.errors.push({ code: 'missing_file', message: item.message, stepId: 'template-apply' });
      }
    }
    const overrideRatio = (inputs.overrides as Record<string, unknown> | undefined)?.aspectRatio;
    if (typeof overrideRatio === 'string' && overrideRatio && overrideRatio !== template.aspectRatio) {
      diagnostics.conflicts.push({
        code: 'param_conflict',
        message: `overrides.aspectRatio=${overrideRatio} 与模板 preset=${template.aspectRatio} 冲突（以覆盖值为准）`,
        stepId: 'template-apply',
      });
    }
  }
}

// ── 入参归一化：结构错误在预览期就报清楚（路由转 400） ────────────────────────

export class PlanInputError extends Error {}

const WORKFLOW_VERSION: Record<WorkflowKind, string> = { 'auto-video': '1', batch: '1', 'template-apply': '1', 'review-resume': '1' };

/** 与 apply 路由 `OverridesSchema` 同步的字段白名单：未知键预览期即拒（C4 同口径）。 */
const OVERRIDE_KEYS = new Set(['voiceId', 'speechSpeed', 'sentencePause', 'sceneGap', 'aspectRatio', 'renderPreset', 'model', 'prompt', 'steps']);
const OVERRIDE_STEP_KEYS = new Set(['source', 'storyboard', 'voice', 'render', 'export']);

function trimmed(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function normalizeOverrides(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new PlanInputError('overrides 必须是对象');
  const source = raw as Record<string, unknown>;
  for (const key of Object.keys(source)) {
    if (!OVERRIDE_KEYS.has(key)) throw new PlanInputError(`overrides 不支持字段 ${key}`);
  }
  const typeError = (key: string, expected: string) => { throw new PlanInputError(`overrides.${key} 必须是 ${expected}`); };
  if (source.voiceId !== undefined && typeof source.voiceId !== 'string') typeError('voiceId', '字符串');
  for (const key of ['speechSpeed', 'sentencePause', 'sceneGap']) {
    if (source[key] !== undefined && typeof source[key] !== 'number') typeError(key, '数字');
  }
  if (source.aspectRatio !== undefined && !['16:9', '9:16'].includes(String(source.aspectRatio))) typeError('aspectRatio', "16:9 或 9:16");
  if (source.renderPreset !== undefined && !['full', 'draft'].includes(String(source.renderPreset))) typeError('renderPreset', "full 或 draft");
  if (source.model !== undefined && !['f5', 'mimo'].includes(String(source.model))) typeError('model', "f5 或 mimo");
  if (source.prompt !== undefined && typeof source.prompt !== 'string') typeError('prompt', '字符串');
  if (source.steps !== undefined) {
    if (!source.steps || typeof source.steps !== 'object' || Array.isArray(source.steps)) typeError('steps', '对象');
    for (const key of Object.keys(source.steps as object)) {
      if (!OVERRIDE_STEP_KEYS.has(key)) throw new PlanInputError(`overrides.steps 不支持字段 ${key}`);
      if (typeof (source.steps as Record<string, unknown>)[key] !== 'boolean') throw new PlanInputError(`overrides.steps.${key} 必须是布尔值`);
    }
  }
  return source;
}

function normalizeAutoInputs(source: Record<string, unknown>): Record<string, unknown> {
  const topic = trimmed(source.topic);
  const sourceText = trimmed(source.sourceText);
  if (!topic && !sourceText) throw new PlanInputError('缺少 topic 或 sourceText');
  return {
    ...(topic ? { topic } : {}),
    ...(sourceText ? { sourceText } : {}),
    styleId: trimmed(source.styleId) ?? 'minimal-tech',
    aspectRatio: source.aspectRatio === '9:16' ? '9:16' : '16:9',
    source: trimmed(source.source) ?? 'text',
    allowIssues: source.allowIssues === true,
  };
}

export function normalizeInputs(kind: WorkflowKind, raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new PlanInputError('inputs 必须是对象');
  const source = raw as Record<string, unknown>;
  switch (kind) {
    case 'auto-video':
      return normalizeAutoInputs(source);
    case 'batch': {
      const items = source.items;
      if (!Array.isArray(items) || items.length === 0) throw new PlanInputError('batch 需要至少 1 个 items');
      if (items.length > 20) throw new PlanInputError('batch items 最多 20 个');
      return { items: items.map(item => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) throw new PlanInputError('batch 的每一项必须是对象');
        return normalizeAutoInputs(item as Record<string, unknown>);
      }) };
    }
    case 'template-apply': {
      const templateId = trimmed(source.templateId);
      const projectId = trimmed(source.projectId);
      if (!templateId) throw new PlanInputError('template-apply 需要 templateId');
      if (!projectId) throw new PlanInputError('template-apply 需要 projectId');
      const result: Record<string, unknown> = { templateId, projectId };
      if (source.overrides !== undefined) result.overrides = normalizeOverrides(source.overrides);
      for (const key of ['applyVoice', 'applyScenes', 'applyExport'] as const) {
        if (source[key] !== undefined) {
          if (typeof source[key] !== 'boolean') throw new PlanInputError(`${key} 必须是布尔值`);
          result[key] = source[key];
        }
      }
      return result;
    }
    case 'review-resume': {
      const projectId = trimmed(source.projectId);
      if (!projectId) throw new PlanInputError('review-resume 需要 projectId');
      const result: Record<string, unknown> = { projectId };
      const reviewKind = trimmed(source.kind);
      if (reviewKind) {
        if (!['script', 'storyboard', 'assets', 'final'].includes(reviewKind)) throw new PlanInputError(`kind 非法：${reviewKind}`);
        result.kind = reviewKind;
      }
      return result;
    }
  }
}

// ── 构建入口 ─────────────────────────────────────────────────────────────────

export type PlanRequest = {
  workflow: { kind: WorkflowKind; version?: string };
  inputs?: unknown;
  gateTier?: string;
  now?: number;
};

/**
 * 产出计划（零副作用：观测全部走 readonlyDb 与本地只读探测）。
 * 任何结构违反 schema 的计划直接抛错——宁可 500 也不返回契约外的 JSON。
 */
export async function buildDryRunPlan(request: PlanRequest): Promise<DryRunPlan> {
  const kind = request.workflow?.kind;
  if (!kind || !(kind in WORKFLOW_VERSION)) throw new PlanInputError(`不支持的 workflow.kind：${String(kind)}`);
  const inputs = normalizeInputs(kind, request.inputs ?? {});
  const projectId = typeof inputs.projectId === 'string' ? inputs.projectId : undefined;
  const templateId = typeof inputs.templateId === 'string' ? inputs.templateId : undefined;
  const observation = await observeState(projectId, templateId);

  let steps: PlanStep[];
  if (kind === 'auto-video') {
    steps = await buildStageChain(inputs, observation, '');
  } else if (kind === 'batch') {
    const chains = await Promise.all(
      (inputs.items as Record<string, unknown>[]).map((item, index) => buildStageChain(item, observation, `b${index}.`)),
    );
    steps = chains.flat().map((step, position) => ({ ...step, index: position + 1 }));
  } else if (kind === 'template-apply') {
    steps = await buildTemplateApplySteps(inputs, observation);
  } else {
    steps = buildReviewResumeSteps(inputs);
  }

  const diagnostics = baseDiagnostics(steps);
  await enrichDiagnostics(kind, inputs, steps, observation, diagnostics);

  const issuedAt = request.now ?? Date.now();
  const plan: DryRunPlan = {
    planContractVersion: PLAN_CONTRACT_VERSION,
    fingerprint: '',
    issuedAt: new Date(issuedAt).toISOString(),
    expiresAt: new Date(issuedAt + PLAN_TTL_MS).toISOString(),
    workflow: { kind, version: request.workflow.version ?? WORKFLOW_VERSION[kind] },
    inputs,
    stateDigest: `sha256:${createHash('sha256').update(canonicalJson({ ...observation, gateTier: request.gateTier ?? 'execute' }), 'utf8').digest('hex')}`,
    steps,
    diagnostics,
    sideEffectFree: true,
    maxCapability: maxCapabilityOf(steps),
  };
  plan.fingerprint = planFingerprint(plan);
  const shape = assertPlanShape(plan);
  if (!shape.valid) throw new Error(`计划结构违反契约 schema：${shape.errors.join('；')}`);
  return plan;
}

// ── 结构校验：对齐 doc/V1.9.4_370_plan.schema.json（与 MCP 侧 validatePlanShape 同权威） ──

const TOP_KEYS = ['planContractVersion', 'fingerprint', 'issuedAt', 'expiresAt', 'workflow', 'inputs', 'stateDigest', 'steps', 'diagnostics', 'sideEffectFree', 'maxCapability'];
const STEP_KEYS = ['index', 'id', 'title', 'dependsOn', 'capability', 'action', 'creates', 'modifies', 'reuses', 'external', 'estimate', 'risk', 'unknown'];
const ACTION_KEYS = ['method', 'path', 'params'];
const ARTIFACT_KEYS = ['type', 'name', 'id', 'projectId', 'reason', 'count'];
const DIAGNOSTIC_KEYS = ['errors', 'warnings', 'missing', 'conflicts', 'cycles'];
const DIAGNOSTIC_ITEM_KEYS = ['code', 'message', 'stepId'];
const MISSING_KEYS = ['models', 'files', 'permissions'];
const SHA_PATTERN = /^sha256:[0-9a-f]{64}$/;
const SEMVER_PATTERN = /^\d+\.\d+\.\d+$/;
const CAPABILITIES = new Set(['read', 'export', 'write', 'execute', 'delete']);
const WORKFLOW_KINDS = new Set(['auto-video', 'batch', 'template-apply', 'review-resume']);
const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
const RISKS = new Set(['low', 'medium', 'high']);
const EXTERNAL_KINDS = new Set(['local-model', 'online-api', 'filesystem', 'network']);
const DIAGNOSTIC_CODES = new Set([
  'missing_model', 'missing_file', 'missing_permission', 'param_conflict',
  'unknown_dependency', 'cyclic_dependency', 'estimate_unknown',
  'plan_stale', 'plan_expired', 'plan_has_errors',
]);

function exactKeys(value: Record<string, unknown>, expected: string[], label: string, errors: string[]) {
  const actual = Object.keys(value).sort().join(',');
  const want = [...expected].sort().join(',');
  if (actual !== want) errors.push(`${label} 字段集不符：[${actual}] ≠ [${want}]`);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function checkArtifactList(value: unknown, label: string, errors: string[]) {
  if (!Array.isArray(value)) { errors.push(`${label} 必须是数组`); return; }
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) { errors.push(`${label} 的元素必须是对象`); continue; }
    const record = item as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (!ARTIFACT_KEYS.includes(key)) errors.push(`${label} 含 schema 外字段 ${key}`);
    }
    if (!isNonEmptyString(record.type)) errors.push(`${label} 元素缺少 type`);
  }
}

function checkDiagnosticList(value: unknown, label: string, errors: string[]) {
  if (!Array.isArray(value)) { errors.push(`${label} 必须是数组`); return; }
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) { errors.push(`${label} 的元素必须是对象`); continue; }
    const record = item as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (!DIAGNOSTIC_ITEM_KEYS.includes(key)) errors.push(`${label} 含 schema 外字段 ${key}`);
    }
    if (!isNonEmptyString(record.code) || !DIAGNOSTIC_CODES.has(record.code)) errors.push(`${label} 的 code 非法：${String(record.code)}`);
    if (!isNonEmptyString(record.message)) errors.push(`${label} 缺少 message`);
  }
}

function checkEstimate(value: unknown, label: string, errors: string[]) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) { errors.push(`${label} 必须是对象`); return; }
  const record = value as Record<string, unknown>;
  if (record.kind === 'time') {
    exactKeys(record, ['kind', 'ms', 'basis'], label, errors);
    if (!Number.isInteger(record.ms) || (record.ms as number) < 0) errors.push(`${label}.ms 必须是非负整数`);
    if (!isNonEmptyString(record.basis)) errors.push(`${label}.basis 不能为空`);
  } else if (record.kind === 'unknown') {
    exactKeys(record, ['kind', 'reason'], label, errors);
    if (!isNonEmptyString(record.reason)) errors.push(`${label}.reason 不能为空`);
  } else {
    errors.push(`${label}.kind 非法：${String(record.kind)}`);
  }
}

/** 返回全部结构违规（一次报全，风格同 MCP 侧 validatePlanShape）。 */
export function assertPlanShape(plan: unknown): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) return { valid: false, errors: ['计划必须是对象'] };
  const record = plan as Record<string, unknown>;
  exactKeys(record, TOP_KEYS, 'plan', errors);
  if (typeof record.planContractVersion !== 'string' || !SEMVER_PATTERN.test(record.planContractVersion)) errors.push('planContractVersion 必须是 x.y.z');
  if (typeof record.fingerprint !== 'string' || !SHA_PATTERN.test(record.fingerprint)) errors.push('fingerprint 必须是 sha256:<64hex>');
  if (typeof record.stateDigest !== 'string' || !SHA_PATTERN.test(record.stateDigest)) errors.push('stateDigest 必须是 sha256:<64hex>');
  for (const key of ['issuedAt', 'expiresAt']) {
    if (typeof record[key] !== 'string' || !Number.isFinite(Date.parse(record[key] as string))) errors.push(`${key} 必须是合法 date-time`);
  }
  if (!record.workflow || typeof record.workflow !== 'object' || Array.isArray(record.workflow)) {
    errors.push('workflow 必须是对象');
  } else {
    const workflow = record.workflow as Record<string, unknown>;
    exactKeys(workflow, ['kind', 'version'], 'workflow', errors);
    if (!isNonEmptyString(workflow.kind) || !WORKFLOW_KINDS.has(workflow.kind)) errors.push(`workflow.kind 非法：${String(workflow.kind)}`);
    if (typeof workflow.version !== 'string') errors.push('workflow.version 必须是字符串');
  }
  if (!record.inputs || typeof record.inputs !== 'object' || Array.isArray(record.inputs)) errors.push('inputs 必须是对象');
  if (!Array.isArray(record.steps) || record.steps.length < 1) {
    errors.push('steps 至少 1 项');
  } else {
    record.steps.forEach((step, position) => {
      const label = `steps[${position}]`;
      if (!step || typeof step !== 'object' || Array.isArray(step)) { errors.push(`${label} 必须是对象`); return; }
      const item = step as Record<string, unknown>;
      exactKeys(item, STEP_KEYS, label, errors);
      if (!Number.isInteger(item.index) || (item.index as number) < 1) errors.push(`${label}.index 必须是 ≥1 的整数`);
      if (!isNonEmptyString(item.id)) errors.push(`${label}.id 不能为空`);
      if (!isNonEmptyString(item.title)) errors.push(`${label}.title 不能为空`);
      if (!Array.isArray(item.dependsOn) || item.dependsOn.some(dep => !isNonEmptyString(dep))) errors.push(`${label}.dependsOn 必须是非空字符串数组`);
      if (!isNonEmptyString(item.capability) || !CAPABILITIES.has(item.capability)) errors.push(`${label}.capability 非法`);
      if (!item.action || typeof item.action !== 'object' || Array.isArray(item.action)) {
        errors.push(`${label}.action 必须是对象`);
      } else {
        const action = item.action as Record<string, unknown>;
        exactKeys(action, ACTION_KEYS, `${label}.action`, errors);
        if (!isNonEmptyString(action.method) || !METHODS.has(action.method)) errors.push(`${label}.action.method 非法`);
        if (typeof action.path !== 'string' || !action.path.startsWith('/api/')) errors.push(`${label}.action.path 必须以 /api/ 开头`);
        if (!action.params || typeof action.params !== 'object' || Array.isArray(action.params)) errors.push(`${label}.action.params 必须是对象`);
      }
      checkArtifactList(item.creates, `${label}.creates`, errors);
      checkArtifactList(item.modifies, `${label}.modifies`, errors);
      checkArtifactList(item.reuses, `${label}.reuses`, errors);
      if (!Array.isArray(item.external)) {
        errors.push(`${label}.external 必须是数组`);
      } else {
        for (const entry of item.external) {
          if (!entry || typeof entry !== 'object' || Array.isArray(entry)) { errors.push(`${label}.external 元素必须是对象`); continue; }
          const external = entry as Record<string, unknown>;
          exactKeys(external, ['kind', 'target', 'charged'], `${label}.external`, errors);
          if (!isNonEmptyString(external.kind) || !EXTERNAL_KINDS.has(external.kind)) errors.push(`${label}.external.kind 非法`);
          if (!isNonEmptyString(external.target)) errors.push(`${label}.external.target 不能为空`);
          if (typeof external.charged !== 'boolean') errors.push(`${label}.external.charged 必须是布尔值`);
        }
      }
      checkEstimate(item.estimate, `${label}.estimate`, errors);
      if (!isNonEmptyString(item.risk) || !RISKS.has(item.risk)) errors.push(`${label}.risk 非法`);
      if (!Array.isArray(item.unknown) || item.unknown.some(entry => !isNonEmptyString(entry))) errors.push(`${label}.unknown 必须是非空字符串数组`);
    });
  }
  if (!record.diagnostics || typeof record.diagnostics !== 'object' || Array.isArray(record.diagnostics)) {
    errors.push('diagnostics 必须是对象');
  } else {
    const diagnostics = record.diagnostics as Record<string, unknown>;
    exactKeys(diagnostics, DIAGNOSTIC_KEYS, 'diagnostics', errors);
    checkDiagnosticList(diagnostics.errors, 'diagnostics.errors', errors);
    checkDiagnosticList(diagnostics.warnings, 'diagnostics.warnings', errors);
    checkDiagnosticList(diagnostics.conflicts, 'diagnostics.conflicts', errors);
    if (!diagnostics.missing || typeof diagnostics.missing !== 'object' || Array.isArray(diagnostics.missing)) {
      errors.push('diagnostics.missing 必须是对象');
    } else {
      const missing = diagnostics.missing as Record<string, unknown>;
      exactKeys(missing, MISSING_KEYS, 'diagnostics.missing', errors);
      for (const key of MISSING_KEYS) {
        if (!Array.isArray(missing[key]) || (missing[key] as unknown[]).some(entry => typeof entry !== 'string')) {
          errors.push(`diagnostics.missing.${key} 必须是字符串数组`);
        }
      }
    }
    if (!Array.isArray(diagnostics.cycles)) {
      errors.push('diagnostics.cycles 必须是数组');
    } else {
      for (const cycle of diagnostics.cycles) {
        if (!Array.isArray(cycle) || cycle.length < 2 || cycle.some(entry => typeof entry !== 'string')) {
          errors.push('diagnostics.cycles 的每一项必须是至少 2 个字符串的数组');
        }
      }
    }
  }
  if (record.sideEffectFree !== true) errors.push('sideEffectFree 必须为 true');
  if (!isNonEmptyString(record.maxCapability) || !CAPABILITIES.has(record.maxCapability)) errors.push('maxCapability 非法');
  return { valid: errors.length === 0, errors };
}
