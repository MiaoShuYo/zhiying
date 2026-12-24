/**
 * Tool registry for the Zhiying MCP server (#337).
 *
 * Every entry is a thin mapping from one REST call the web UI already makes onto
 * a tool: name, page it mirrors, route, JSON Schema, and the request to build.
 * Nothing here re-implements business logic — the web service stays the single
 * source of truth, so MCP and page behaviour cannot drift apart.
 *
 * `page` and `route` are what `TOOLS.md` is generated from and what
 * `test/tools.test.ts` checks for completeness, so the mapping table can never be
 * silently sampled.
 */

import type { ApiClient } from './api.js';
import type { Impact } from './confirm.js';
import type { ConfirmationGate } from './confirmation.js';
import { ERROR_CODES, fail, ok, type ToolResult } from './result.js';
import { advanceAutoRun, buildAutoPlan, KNOWN_STYLE_IDS, resolveSourceText, validateAutoInput } from './auto.js';
import { assertReadOnly, planFingerprint, PLAN_CONTRACT_VERSION, validatePlanShape, DRYRUN_PREVIEW_ENDPOINT } from './dryrun.js';
import { LONG_TIMEOUT_MS, resolveTimeoutMs } from './config.js';

export type JsonSchema = { type?: string; description?: string; [key: string]: unknown };

export type RequestPlan = {
  method: string;
  path: string;
  query?: Record<string, unknown>;
  json?: unknown;
  form?: FormData;
  headers?: Record<string, string>;
};

export type ToolContext = {
  api: ApiClient;
  /** Signs and verifies destructive-operation confirmations (#368). */
  confirmation: ConfirmationGate;
  /** Server-side rights registry (#455): tiers, revocation, resource scope. */
  tokens: import('./token-registry.js').TokenRegistry;
  /** Background driver for #338 runs; absent in unit tests that drive steps directly. */
  auto?: import('./auto.js').AutoDriver;
};

export type ToolDef = {
  /** `zhiying_<domain>_<action>` */
  name: string;
  /** UI surface this tool mirrors, for the TOOLS.md mapping table. */
  page: string;
  /** `METHOD /api/...` — the exact route this tool calls. */
  route: string;
  /** Chinese description surfaced in `tools/list`. */
  description: string;
  inputSchema: JsonSchema;
  /** `true`, or a predicate for tools that are only destructive for some args. */
  sensitive?: boolean | ((args: Record<string, unknown>, ctx: ToolContext) => boolean | Promise<boolean>);
  /** Present when a local operator must perform this tool's action in the UI. */
  operatorOnly?: string;
  /** Impact preview shown when a sensitive call arrives without a valid confirmation token. */
  preview?: (args: Record<string, unknown>, ctx: ToolContext) => Promise<Impact> | Impact;
  /** Extra semantic validation beyond the JSON Schema; returns a Chinese message. */
  validate?: (args: Record<string, unknown>) => string | null;
  /**
   * Per-tool default budget for synchronous upstream calls that legitimately take
   * minutes (voice synthesis, scene regeneration, OCR…). Tools without it use the
   * server-wide default; a client-supplied `timeoutMs` argument always wins.
   */
  timeoutMs?: number;
  /**
   * Binary hard rule (#337-A): tools marked here never fetch the resource body.
   * They return `{ url, note }` pointing at the local web service, which serves the
   * bytes itself. Either a boolean or a predicate for tools that are binary only
   * for some arguments (e.g. visual-qa with an explicit `file`).
   */
  returnsUrl?: boolean | ((args: Record<string, unknown>) => boolean);
  /**
   * Variant for routes that have a cheap JSON probe of the same resource: the call
   * still runs (so 404/409/stale semantics survive) but the payload gains a `url`
   * instead of ever streaming the bytes. `strip` lists probe-only query keys that
   * must NOT appear in the download URL (otherwise it would return the JSON probe).
   */
  attachUrl?: { strip?: string[] };
  /**
   * Composite handler for tools that are more than one HTTP call (the #338
   * orchestrator validates, creates a project, then advances the chain). When set
   * it replaces `build` + the single request, after schema/confirm validation.
   */
  execute?: (args: Record<string, unknown>, ctx: ToolContext) => Promise<ToolResult<unknown>>;
  /** Explicit capability override when the classification rules would get it wrong
   * (e.g. the #370 preview must stay callable by a readonly token). */
  capability?: import('./permissions.js').Capability;
  /** Single-request handler. Every tool must provide `execute` or `build`. */
  build?: (args: Record<string, unknown>) => RequestPlan | Promise<RequestPlan>;
};

/** Appended to every URL payload so the client knows where the bytes actually live. */
export const URL_NOTE = '该地址由本地 Web 服务（ZHIYING_API_BASE）直接提供，需服务在运行；MCP 不传输二进制内容，客户端用 HTTP GET 下载。';

/**
 * Optional per-call budget override exposed on every tool (`#337` long-call fix).
 * Long tools default to `LONG_TIMEOUT_MS`; clients can raise it for a big batch or
 * lower it when they only want a quick probe.
 */
export const TIMEOUT_ARGUMENT = 'timeoutMs';

const TIMEOUT_PROPERTY: JsonSchema = {
  type: 'integer',
  description: `本次调用的超时毫秒数（1000-${2 * 60 * 60 * 1000}）。省略时长耗时工具用 600000、其余用 30000`,
  minimum: 1_000,
  maximum: 2 * 60 * 60 * 1000,
};

/** Merge `timeoutMs` into a tool's schema so validation and tools/list agree. */
export function withTimeoutArgument(schema: JsonSchema): JsonSchema {
  const properties = { ...((schema.properties ?? {}) as Record<string, JsonSchema>), [TIMEOUT_ARGUMENT]: TIMEOUT_PROPERTY };
  return { ...schema, properties };
}

// ---------------------------------------------------------------------------
// JSON Schema shorthands
// ---------------------------------------------------------------------------

const str = (description: string, extra: JsonSchema = {}): JsonSchema => ({ type: 'string', description, ...extra });
const bool = (description: string): JsonSchema => ({ type: 'boolean', description });
const int = (description: string, extra: JsonSchema = {}): JsonSchema => ({ type: 'integer', description, ...extra });
const num = (description: string, extra: JsonSchema = {}): JsonSchema => ({ type: 'number', description, ...extra });
const arr = (description: string, items: JsonSchema, extra: JsonSchema = {}): JsonSchema => ({ type: 'array', description, items, ...extra });
const obj = (properties: Record<string, JsonSchema>, required: string[] = []): JsonSchema => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});

const projectId = (description = '项目 ID'): JsonSchema => str(description, { minLength: 1 });
const jobId = (description = '任务 ID'): JsonSchema => str(description, { minLength: 1 });

/** Mirrors `PARAM_CONTENT_TYPES` in apps/web/src/lib/param-planner.ts (not importable here). */
const PARAM_CONTENT_TYPES = ['technical-doc', 'table', 'code', 'formula', 'long-form', 'general'] as const;
/** Mirrors `LLM_CAPABILITIES` in apps/web/src/lib/llm/types.ts (not importable here). */
const LLM_CAPABILITIES = ['structured-output', 'json-mode', 'streaming', 'usage', 'tool-calling', 'vision'] as const;

/** Base64 file payload; decoded server-side into a multipart File. */
const filePayload = (description: string): JsonSchema => obj(
  {
    name: str('原始文件名，含扩展名'),
    base64: str(`${description}（base64 编码）`, { minLength: 1 }),
  },
  ['name', 'base64'],
);

/**
 * Destructive-operation credential (#368). Deliberately has no `type`: a bare
 * `confirm: true` must reach the gate (which refuses it) rather
 * than fail schema validation with a less actionable error.
 */
const CONFIRM: JsonSchema = {
  description:
    '仅为兼容旧客户端保留。敏感操作须在知影页面由操作者确认；MCP 不签发可执行令牌',
};

/** Shared by the three #338 tools so plan/start/status accept the same constraints. */
const AUTO_INPUT_SCHEMA: Record<string, JsonSchema> = {
  topic: str('创作主题。与 sourceText 二选一；主题会套用固定模板生成资料正文（不做模型调用）'),
  sourceText: str('资料原文（网页链接或正文，30-2000000 字符）。与 topic 二选一，提供后优先使用'),
  name: str('项目名称，1-100 字符，省略时自动生成'),
  aspectRatio: str('画幅比例 16:9（默认）/ 9:16', { enum: ['16:9', '9:16'] }),
  styleId: str('视觉风格', { enum: [...KNOWN_STYLE_IDS] }),
  language: str('期望语言标签（如 zh/en/ja）。仅记录：旁白语言跟随资料正文语言'),
  durationSeconds: int('期望时长（秒，10-7200）。仅记录：实际时长由分镜场景时长决定', { minimum: 10, maximum: 7200 }),
  allowIssues: bool('是否接受导出前检查的阻断项与渲染风险（等价于页面上手动确认；默认 false，不代用户放行）'),
};

// ---------------------------------------------------------------------------
// Shared impact previews (they read the current state so the preview is real)
// ---------------------------------------------------------------------------

type UnknownRecord = Record<string, unknown>;

function asRecord(value: unknown): UnknownRecord | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as UnknownRecord) : null;
}

function sceneCount(payload: unknown): number | null {
  const project = asRecord(payload);
  const board = asRecord(project?.storyboard);
  return Array.isArray(board?.scenes) ? board.scenes.length : null;
}

async function projectImpact(args: UnknownRecord, ctx: ToolContext, verb: string): Promise<Impact> {
  const id = String(args.id ?? '');
  const response = await ctx.api.request('GET', `/api/projects/${encodeURIComponent(id)}`);
  const project = response.ok ? asRecord(response.data) : null;
  const name = typeof project?.name === 'string' && project.name ? project.name : id;
  const scenes = sceneCount(project);
  return {
    summary: `${verb}「${name}」，包含${scenes === null ? '其全部' : `${scenes} 个场景的`}分镜、素材、语音与导出文件，此操作不可撤销`,
    affected: [`项目 ${name}`, ...(scenes === null ? [] : [`场景 ${scenes} 个`]), '项目素材与导出文件'],
  };
}

async function storyboardImpact(args: UnknownRecord, ctx: ToolContext): Promise<Impact> {
  const id = String(args.id ?? '');
  const response = await ctx.api.request('GET', `/api/projects/${encodeURIComponent(id)}`);
  const current = sceneCount(response.ok ? response.data : null);
  const next = Array.isArray(args.storyboard) ? null : Array.isArray(asRecord(args.storyboard)?.scenes) ? (asRecord(args.storyboard)!.scenes as unknown[]).length : 0;
  if (current === null) {
    return { summary: '将用提交的分镜覆盖当前分镜（无法读取现有分镜，可能清空全部场景）', affected: [`项目 ${id}`] };
  }
  if (next === null || next === 0) {
    return { summary: '提交的分镜没有任何场景，会清空当前全部场景', affected: [`项目 ${id}`, `将清空 ${current} 个现有场景`] };
  }
  if (next < current) {
    return { summary: `提交的场景数（${next}）少于现有场景数（${current}），会删除 ${current - next} 个场景`, affected: [`项目 ${id}`, `将删除 ${current - next} 个场景`] };
  }
  return { summary: '分镜内容将被整体覆盖', affected: [`项目 ${id}`, `现有场景 ${current} 个 → 提交后 ${next} 个`] };
}

function idImpact(summary: string, label: string): (args: UnknownRecord) => Impact {
  return args => ({ summary, affected: [`${label} ${String(args.id ?? args.path ?? '')}`] });
}

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

/**
 * Version of the tool contract (names, schemas, error codes, semantics).
 * Bump MINOR for compatible additions, MAJOR for anything a client could notice
 * breaking — see CHANGELOG.md for the rules and the history.
 */
export const CONTRACT_VERSION = '4.3.0';

const PROJECTS = '/api/projects';

const RAW_TOOLS: ToolDef[] = [
  // ----- 首页 dashboard -----------------------------------------------------
  {
    name: 'zhiying_project_list',
    page: '首页 dashboard',
    route: 'GET /api/projects',
    description: '分页列出项目（按名称/正文搜索、按状态筛选、按更新时间/创建时间/名称排序），返回每个项目的状态与场景数',
    inputSchema: obj({
      q: str('搜索词，匹配项目名称或正文'),
      status: str('状态筛选，例如 storyboarding、awaiting_review、completed'),
      sort: str('排序字段：updated（默认）/ created / name'),
      order: str('排序方向：desc（默认）/ asc'),
    }),
    build: args => ({ method: 'GET', path: `${PROJECTS}`, query: { q: args.q, status: args.status, sort: args.sort, order: args.order } }),
  },
  {
    name: 'zhiying_project_create',
    page: '首页 dashboard · 新建视频',
    route: 'POST /api/projects',
    description: '创建讲解视频项目并启动资料读取。text（粘贴正文或网页链接）与 file（导入 PDF/Markdown/PPTX，base64）至少提供一个',
    inputSchema: obj({
      name: str('项目名称，1-100 字符', { minLength: 1, maxLength: 100 }),
      text: str('资料正文或网页链接；与 file 二选一，正文需至少 30 字符'),
      file: filePayload('导入文件内容'),
      styleId: str('视觉风格 ID，默认 minimal-tech'),
      stylePack: str('风格包 ID，留空使用默认'),
      aspectRatio: str('画幅比例 16:9（默认）或 9:16', { enum: ['16:9', '9:16'] }),
      importMode: str('PPT 导入方式 rebuild（默认）或 preserve', { enum: ['rebuild', 'preserve'] }),
      generationMode: str('生成模式 standard（默认）或 html', { enum: ['standard', 'html'] }),
      preferLocalAI: bool('是否优先使用本地 AI 分析（默认 false）'),
      brandKitId: str('项目使用的 Brand Kit ID，留空不使用'),
    }, ['name']),
    validate: args => (typeof args.text === 'string' && args.text.trim() ? null : args.file ? null : '必须提供 text 或 file 之一'),
    async build(args) {
      const form = new FormData();
      form.set('name', String(args.name));
      if (typeof args.text === 'string') form.set('text', args.text);
      form.set('styleId', String(args.styleId ?? 'minimal-tech'));
      form.set('stylePack', String(args.stylePack ?? ''));
      form.set('aspectRatio', String(args.aspectRatio ?? '16:9'));
      form.set('importMode', String(args.importMode ?? 'rebuild'));
      form.set('generationMode', String(args.generationMode ?? 'standard'));
      form.set('preferLocalAI', String(args.preferLocalAI === true));
      form.set('brandKitId', String(args.brandKitId ?? '').trim());
      const file = asRecord(args.file);
      if (file) form.set('file', toFile(file, 30 * 1024 * 1024));
      return { method: 'POST', path: PROJECTS, form };
    },
  },
  {
    name: 'zhiying_project_rename',
    page: '首页 dashboard · 项目设置',
    route: 'PATCH /api/projects/{id}',
    description: '重命名项目（1-100 字符）',
    inputSchema: obj({ id: projectId(), name: str('新的项目名称', { minLength: 1, maxLength: 100 }) }, ['id', 'name']),
    build: args => ({ method: 'PATCH', path: `${PROJECTS}/${encodeURIComponent(String(args.id))}`, json: { name: args.name } }),
  },
  {
    name: 'zhiying_project_delete',
    page: '首页 dashboard · 项目设置',
    route: 'DELETE /api/projects/{id}',
    description: '删除项目及其全部场景、素材、语音与导出文件。破坏性操作，请在知影页面确认',
    inputSchema: obj({ id: projectId(), confirm: CONFIRM }, ['id']),
    sensitive: true,
    preview: (args, ctx) => projectImpact(args, ctx, '将永久删除项目'),
    build: args => ({ method: 'DELETE', path: `${PROJECTS}/${encodeURIComponent(String(args.id))}` }),
  },
  {
    name: 'zhiying_project_get',
    page: '项目编辑器 · 通用',
    route: 'GET /api/projects/{id}',
    description: '读取项目详情：状态、分镜、最近任务与素材，用于轮询生成进度',
    inputSchema: obj({ id: projectId() }, ['id']),
    build: args => ({ method: 'GET', path: `${PROJECTS}/${encodeURIComponent(String(args.id))}` }),
  },
  {
    name: 'zhiying_project_recover',
    page: '项目编辑器 · 失败重试卡片',
    route: 'POST /api/projects/{id}/recover',
    description: '恢复项目中被中断的任务（沿用现有章节检查点续跑）',
    inputSchema: obj({ id: projectId() }, ['id']),
    build: args => ({ method: 'POST', path: `${PROJECTS}/${encodeURIComponent(String(args.id))}/recover` }),
  },
  {
    name: 'zhiying_project_retry',
    page: '项目编辑器 · 失败重试卡片',
    route: 'POST /api/projects/{id}/retry',
    description: '重新执行项目任务。mode=step 从失败步骤继续；mode=restart 从头重新执行（会清空当前分镜，属破坏性操作，需两步确认）',
    inputSchema: obj({ id: projectId(), mode: str('step（默认，从失败步骤继续）/ restart（从头重新执行，需 confirm）', { enum: ['step', 'restart'] }), confirm: CONFIRM }, ['id']),
    sensitive: args => args.mode === 'restart',
    preview: (args, ctx) => projectImpact(args, ctx, '将从头重新执行，清空当前分镜并重新生成'),
    build: args => ({ method: 'POST', path: `${PROJECTS}/${encodeURIComponent(String(args.id))}/retry`, json: { mode: args.mode ?? 'step' } }),
  },
  {
    name: 'zhiying_project_apply_template',
    page: '项目编辑器 · 制作方案',
    route: 'POST /api/projects/{id}/production-template',
    description: '把已保存的制作方案应用到项目（语音、项目设置与逐场景语速/停顿）。切换声音会使受影响场景的语音失效并需重新生成；overrides 只影响本次应用、模板本体不动',
    inputSchema: obj({
      id: projectId(),
      templateId: str('制作方案 ID', { minLength: 1 }),
      applyVoice: bool('是否应用声音设置（默认 true）'),
      applyScenes: bool('是否应用逐场景语速与停顿（默认 true）'),
      applyExport: bool('是否应用导出设置（默认 true）'),
      renderPreset: str('渲染预设：full（默认）或 draft', { enum: ['full', 'draft'] }),
      overrides: {
        type: 'object',
        description: '单次应用的参数覆盖，只影响本次应用（白名单：voiceId/speechSpeed/sentencePause/sceneGap/aspectRatio/renderPreset/steps{storyboard,voice,render,export}，steps 按位合并；白名单外字段服务端 400 拒绝）',
      },
    }, ['id', 'templateId']),
    build: args => ({
      method: 'POST',
      path: `${PROJECTS}/${encodeURIComponent(String(args.id))}/production-template`,
      json: {
        templateId: args.templateId,
        applyVoice: args.applyVoice !== false,
        applyScenes: args.applyScenes !== false,
        applyExport: args.applyExport !== false,
        ...(args.renderPreset ? { renderPreset: args.renderPreset } : {}),
        ...(args.overrides ? { overrides: args.overrides } : {}),
      },
    }),
  },
  {
    name: 'zhiying_project_storage',
    page: '项目编辑器 · 素材管理',
    route: 'GET /api/projects/{id}/storage',
    description: '统计项目磁盘占用：素材、语音、导出、页面、源文件、备份及未被引用的素材',
    inputSchema: obj({ id: projectId() }, ['id']),
    build: args => ({ method: 'GET', path: `${PROJECTS}/${encodeURIComponent(String(args.id))}/storage` }),
  },
  {
    name: 'zhiying_project_storage_clean',
    page: '项目编辑器 · 素材管理',
    route: 'DELETE /api/projects/{id}/storage',
    description: '按路径批量清理项目素材（被场景或背景音乐引用的会被跳过）。破坏性操作，请在知影页面确认',
    inputSchema: obj({ id: projectId(), paths: arr('要清理的素材路径列表，例如 projects/<id>/assets/x.png', str('素材路径')), confirm: CONFIRM }, ['id', 'paths']),
    sensitive: true,
    preview: args => ({
      summary: `将清理 ${Array.isArray(args.paths) ? args.paths.length : 0} 个素材文件（仍被场景引用的会自动跳过）`,
      affected: (Array.isArray(args.paths) ? args.paths : []).map(value => String(value)),
    }),
    build: args => ({ method: 'DELETE', path: `${PROJECTS}/${encodeURIComponent(String(args.id))}/storage`, json: { paths: args.paths } }),
  },

  // ----- 资料来源 -----------------------------------------------------------
  {
    name: 'zhiying_source_get',
    page: '项目编辑器 · 来源资料',
    route: 'GET /api/projects/{id}/source',
    description: '读取项目正文与资料解析结果 extraction',
    inputSchema: obj({ id: projectId() }, ['id']),
    build: args => ({ method: 'GET', path: `${PROJECTS}/${encodeURIComponent(String(args.id))}/source` }),
  },
  {
    name: 'zhiying_source_update',
    page: '项目编辑器 · 来源资料',
    route: 'POST /api/projects/{id}/source',
    description: '替换项目正文并重新进入分析流程（正文需 30 到 2000000 字符）',
    inputSchema: obj({ id: projectId(), text: str('新的资料正文', { minLength: 30, maxLength: 2_000_000 }) }, ['id', 'text']),
    build: args => ({ method: 'POST', path: `${PROJECTS}/${encodeURIComponent(String(args.id))}/source`, json: { text: args.text } }),
  },
  {
    name: 'zhiying_source_pages_update',
    page: '项目编辑器 · 来源页复核',
    route: 'POST /api/projects/{id}/source/pages',
    description: '重新提取指定来源页（可强制 OCR），用于修正识别失败的页面',
    inputSchema: obj({ id: projectId(), pages: arr('页码列表', int('页码', { minimum: 1 })), forceOcr: bool('是否强制 OCR（默认 false）') }, ['id', 'pages']),
    build: args => ({ method: 'POST', path: `${PROJECTS}/${encodeURIComponent(String(args.id))}/source/pages`, json: { pages: args.pages, forceOcr: args.forceOcr === true } }),
  },

  // ----- 分镜 ---------------------------------------------------------------
  {
    name: 'zhiying_storyboard_save',
    page: '项目编辑器 · 故事板',
    route: 'PUT /api/projects/{id}/storyboard',
    description: '整体保存分镜（带 if-match 版本校验）。当提交的场景数少于现有场景数或清空场景时属破坏性操作，需要两步确认',
    inputSchema: obj({
      id: projectId(),
      storyboard: { type: 'object', description: '完整分镜对象（与页面保存分镜的请求体一致）' },
      revision: int('当前分镜版本号，用于乐观锁；省略则不做版本校验', { minimum: 0 }),
      confirm: CONFIRM,
    }, ['id', 'storyboard']),
    sensitive: async (args, ctx) => {
      const impact = await storyboardImpact(args, ctx);
      return impact.summary.includes('删除') || impact.summary.includes('清空');
    },
    preview: storyboardImpact,
    build: args => {
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (typeof args.revision === 'number') headers['if-match'] = String(args.revision);
      return { method: 'PUT', path: `${PROJECTS}/${encodeURIComponent(String(args.id))}/storyboard`, json: args.storyboard, headers };
    },
  },
  {
    name: 'zhiying_scene_regenerate',
    page: '项目编辑器 · 故事板',
    route: 'POST /api/projects/{id}/scenes/{sceneId}/regenerate',
    description: '重新生成单个场景（正文与视觉），成功后返回新的分镜',
    inputSchema: obj({ id: projectId(), sceneId: str('场景 ID', { minLength: 1 }) }, ['id', 'sceneId']),
    build: args => ({ method: 'POST', path: `${PROJECTS}/${encodeURIComponent(String(args.id))}/scenes/${encodeURIComponent(String(args.sceneId))}/regenerate` }),
  },
  {
    name: 'zhiying_chapter_retry',
    page: '项目编辑器 · 故事板（V1.9.3 #340）',
    route: 'POST /api/projects/{id}/chapters/{index}/retry',
    description: '把分镜检查点回退到指定章节之前的批边界并重跑该章（依赖变化的坏产物会失效重做）。项目已有活动任务时返回 409',
    inputSchema: obj({ id: projectId(), index: int('章节序号，从 1 开始', { minimum: 1 }) }, ['id', 'index']),
    build: args => ({ method: 'POST', path: `${PROJECTS}/${encodeURIComponent(String(args.id))}/chapters/${encodeURIComponent(String(args.index))}/retry` }),
  },
  {
    name: 'zhiying_source_replace_impact',
    page: '项目编辑器 · 来源资料（#474 重新导入）',
    route: 'GET /api/projects/{id}/source/replace',
    description: '重新导入前的影响面预览：当前资料类型/文件名、受影响的分镜场景与语音段数量、能否替换及被阻断原因。先读它拿到 updatedAt，再调 zhiying_source_replace',
    inputSchema: obj({ id: projectId() }, ['id']),
    build: args => ({ method: 'GET', path: `${PROJECTS}/${encodeURIComponent(String(args.id))}/source/replace` }),
  },
  {
    name: 'zhiying_source_replace',
    page: '项目编辑器 · 来源资料（#474 重新导入）',
    route: 'POST /api/projects/{id}/source/replace',
    description: '替换项目资料来源（暂存→解析→原子替换，202 异步；解析失败时旧资料零改动、状态回滚）。expectedUpdatedAt 必传（取自影响面预览），不一致返回 409 stale_source；invalidateStoryboard=true 会作废现有分镜与检查点，属破坏性操作需两步确认',
    inputSchema: obj({
      id: projectId(),
      expectedUpdatedAt: str('当前资料的 updatedAt，来自 GET /source/replace，用于防止并发覆盖', { minLength: 1 }),
      file: filePayload('新资料文件内容（pdf/md/pptx）'),
      text: str('新资料正文，或 http(s) 开头的网页链接'),
      importMode: str('PPTX 导入方式：rebuild（默认）/ preserve', { enum: ['rebuild', 'preserve'] }),
      invalidateStoryboard: bool('是否同时作废现有分镜与检查点（默认 false，保留旧分镜；成片与导出永不删除）'),
      confirm: CONFIRM,
    }, ['id', 'expectedUpdatedAt']),
    // 最大伤害决定能力：清分镜时它是删除类，因此整体归入 delete 档（保守）。
    sensitive: args => args.invalidateStoryboard === true,
    preview: async (args, ctx) => {
      const impact = await ctx.api.request('GET', `${PROJECTS}/${encodeURIComponent(String(args.id))}/source/replace`);
      const data = impact.ok ? (impact.data as { impact?: { storyboardScenes?: number; audioScenes?: number; exports?: number } } | null) : null;
      const scenes = data?.impact?.storyboardScenes;
      const audio = data?.impact?.audioScenes;
      return {
        summary: `将作废现有分镜与检查点并重新导入资料${scenes === undefined ? '' : `（当前 ${scenes} 个分镜场景、${audio ?? 0} 段语音将失效，${data?.impact?.exports ?? 0} 个成片与导出保留）`}`,
        affected: [
          `项目 ${String(args.id)}`,
          ...(scenes === undefined ? [] : [`分镜场景 ${scenes} 个（将作废）`, `场景语音 ${audio ?? 0} 段（将失效）`]),
          '成片与导出记录（保留，不删除）',
        ],
      };
    },
    validate: args => (args.file || typeof args.text === 'string' ? null : '必须提供 file 或 text 之一'),
    build: args => {
      const form = new FormData();
      const file = asRecord(args.file);
      if (file) form.set('file', toFile(file, 30 * 1024 * 1024));
      if (typeof args.text === 'string') form.set('text', args.text);
      if (typeof args.importMode === 'string') form.set('importMode', args.importMode);
      form.set('expectedUpdatedAt', String(args.expectedUpdatedAt));
      form.set('invalidateStoryboard', args.invalidateStoryboard === true ? 'true' : 'false');
      return { method: 'POST', path: `${PROJECTS}/${encodeURIComponent(String(args.id))}/source/replace`, form };
    },
  },

  // ----- 声音设置 -----------------------------------------------------------
  {
    name: 'zhiying_voice_draft_get',
    page: '项目编辑器 · 声音设置',
    route: 'GET /api/projects/{id}/voice/draft',
    description: '读取已保存的参考音频、转录文本与语速',
    inputSchema: obj({ id: projectId() }, ['id']),
    build: args => ({ method: 'GET', path: `${PROJECTS}/${encodeURIComponent(String(args.id))}/voice/draft` }),
  },
  {
    name: 'zhiying_voice_draft_upload',
    page: '项目编辑器 · 声音设置',
    route: 'POST /api/projects/{id}/voice/draft',
    description: '上传参考音频草稿（wav/mp3/flac/ogg/m4a，base64）',
    inputSchema: obj({ id: projectId(), audio: filePayload('参考音频内容') }, ['id', 'audio']),
    async build(args) {
      const form = new FormData();
      form.set('audio', toFile(asRecord(args.audio)!, 20 * 1024 * 1024));
      return { method: 'POST', path: `${PROJECTS}/${encodeURIComponent(String(args.id))}/voice/draft`, form };
    },
  },
  {
    name: 'zhiying_voice_draft_update',
    page: '项目编辑器 · 声音设置',
    route: 'PATCH /api/projects/{id}/voice/draft',
    description: '保存参考音频的转录文本或语速（0.5-3）',
    inputSchema: obj({ id: projectId(), transcript: str('参考音频的准确转录'), speed: num('语速，范围 0.5 到 3', { minimum: 0.5, maximum: 3 }) }, ['id']),
    validate: args => (typeof args.transcript === 'string' || typeof args.speed === 'number' ? null : '必须提供 transcript 或 speed 之一'),
    build: args => ({ method: 'PATCH', path: `${PROJECTS}/${encodeURIComponent(String(args.id))}/voice/draft`, json: { ...(typeof args.transcript === 'string' ? { transcript: args.transcript } : {}), ...(typeof args.speed === 'number' ? { speed: args.speed } : {}) } }),
  },
  {
    name: 'zhiying_voice_profile_create',
    page: '项目编辑器 · 声音设置',
    route: 'POST /api/projects/{id}/voice',
    description: '用参考音频与转录创建项目声音档案',
    inputSchema: obj({ id: projectId(), voiceId: str('声音档案 ID，默认 my-voice'), transcript: str('参考音频的准确转录', { minLength: 1 }), audio: filePayload('参考音频内容') }, ['id', 'transcript']),
    validate: args => (args.audio || typeof args.draftName === 'string' ? null : '必须提供 audio 或 draftName 之一'),
    async build(args) {
      const form = new FormData();
      form.set('voiceId', String(args.voiceId ?? 'my-voice'));
      form.set('transcript', String(args.transcript));
      const file = asRecord(args.audio);
      if (file) form.set('audio', toFile(file, 20 * 1024 * 1024));
      else form.set('draftName', String(args.draftName ?? ''));
      return { method: 'POST', path: `${PROJECTS}/${encodeURIComponent(String(args.id))}/voice`, form };
    },
  },
  {
    name: 'zhiying_voice_preview',
    page: '项目编辑器 · 声音设置',
    route: 'POST /api/projects/{id}/voice/preview',
    description: '用当前声音档案试听指定文本的合成效果',
    inputSchema: obj({ id: projectId(), text: str('要试听的文本', { minLength: 1 }), speed: num('语速，范围 0.5 到 3', { minimum: 0.5, maximum: 3 }) }, ['id', 'text']),
    build: args => ({ method: 'POST', path: `${PROJECTS}/${encodeURIComponent(String(args.id))}/voice/preview`, json: { text: args.text, speed: args.speed } }),
  },
  {
    name: 'zhiying_voice_generate',
    page: '项目编辑器 · 声音设置',
    route: 'POST /api/projects/{id}/voice/generate',
    description: '为场景生成语音。省略 sceneId 时生成全部场景；force=true 强制重新生成。上游同步等待合成与对齐，默认 600s 超时',
    inputSchema: obj({ id: projectId(), speed: num('语速，范围 0.5 到 3', { minimum: 0.5, maximum: 3 }), sceneId: str('仅生成该场景 ID，省略则全部'), force: bool('是否强制重新生成已完成的语音') }, ['id']),
    build: args => ({ method: 'POST', path: `${PROJECTS}/${encodeURIComponent(String(args.id))}/voice/generate`, json: { ...(typeof args.speed === 'number' ? { speed: args.speed } : {}), ...(typeof args.sceneId === 'string' ? { sceneId: args.sceneId } : {}), ...(args.force === true ? { force: true } : {}) } }),
  },

  // ----- 渲染导出 -----------------------------------------------------------
  {
    name: 'zhiying_preflight_check',
    page: '项目编辑器 · 渲染导出',
    route: 'GET /api/projects/{id}/preflight',
    description: '执行导出前检查，返回阻断项与风险项（preset: full 或 draft）',
    inputSchema: obj({ id: projectId(), preset: str('预设：full（默认）或 draft', { enum: ['full', 'draft'] }) }, ['id']),
    build: args => ({ method: 'GET', path: `${PROJECTS}/${encodeURIComponent(String(args.id))}/preflight`, query: { preset: args.preset } }),
  },
  {
    name: 'zhiying_render_estimate',
    page: '项目编辑器 · 渲染导出',
    route: 'GET /api/projects/{id}/render-estimate',
    description: '估算渲染耗时与磁盘占用，并提示可复用的片段缓存',
    inputSchema: obj({ id: projectId(), preset: str('预设：full（默认）或 draft', { enum: ['full', 'draft'] }) }, ['id']),
    build: args => ({ method: 'GET', path: `${PROJECTS}/${encodeURIComponent(String(args.id))}/render-estimate`, query: { preset: args.preset } }),
  },
  {
    name: 'zhiying_render_start',
    page: '项目编辑器 · 渲染导出',
    route: 'POST /api/projects/{id}/render',
    description: '开始渲染视频。检查发现阻断项时需 allowIssues=true；估算提示风险时需 confirmRisks=true',
    inputSchema: obj({ id: projectId(), preset: str('预设：full（默认）或 draft', { enum: ['full', 'draft'] }), allowIssues: bool('存在阻断项时仍继续（会产出有问题的视频）'), confirmRisks: bool('确认接受渲染风险') }, ['id']),
    build: args => ({ method: 'POST', path: `${PROJECTS}/${encodeURIComponent(String(args.id))}/render`, json: { preset: args.preset ?? 'full', allowIssues: args.allowIssues === true, confirmRisks: args.confirmRisks === true } }),
  },
  {
    name: 'zhiying_export_flow',
    page: '项目编辑器 · 渲染导出',
    route: 'GET /api/projects/{id}/export-flow',
    description: '读取导出流程步骤与当前进度',
    inputSchema: obj({ id: projectId(), preset: str('预设：full（默认）或 draft', { enum: ['full', 'draft'] }) }, ['id']),
    build: args => ({ method: 'GET', path: `${PROJECTS}/${encodeURIComponent(String(args.id))}/export-flow`, query: { preset: args.preset } }),
  },
  {
    name: 'zhiying_export_list',
    page: '项目编辑器 · 质检交付',
    route: 'GET /api/projects/{id}/exports',
    description: '列出项目的历史导出记录（可关闭自动校验 validate=0）',
    inputSchema: obj({ id: projectId(), validate: str('设为 0 跳过自动校验', { enum: ['0', '1'] }) }, ['id']),
    build: args => ({ method: 'GET', path: `${PROJECTS}/${encodeURIComponent(String(args.id))}/exports`, query: { validate: args.validate } }),
  },
  {
    name: 'zhiying_export_validate',
    page: '项目编辑器 · 质检交付',
    route: 'POST /api/projects/{id}/exports/{jobId}/validate',
    description: '对指定导出任务执行成片校验',
    inputSchema: obj({ id: projectId(), jobId: jobId('导出任务 ID') }, ['id', 'jobId']),
    build: args => ({ method: 'POST', path: `${PROJECTS}/${encodeURIComponent(String(args.id))}/exports/${encodeURIComponent(String(args.jobId))}/validate` }),
  },
  {
    name: 'zhiying_output_url',
    page: '项目编辑器 · 成片精修 / 导出下载',
    route: 'GET /api/projects/{id}/output',
    description: '返回成片视频的下载地址（二进制一律返回 URL，MCP 不拉流）；配合 zhiying_export_list 可拿到 outputPath 等元数据',
    inputSchema: obj({ id: projectId(), jobId: str('导出任务 ID，省略则返回最新成片'), inline: bool('设为 true 时浏览器内联预览（不下载）') }, ['id']),
    returnsUrl: true,
    build: args => ({ method: 'GET', path: `${PROJECTS}/${encodeURIComponent(String(args.id))}/output`, query: { jobId: args.jobId, inline: args.inline === true ? '1' : undefined } }),
  },

  // ----- 质检交付 -----------------------------------------------------------
  {
    name: 'zhiying_qc_report',
    page: '项目编辑器 · 质检交付',
    route: 'GET /api/projects/{id}/qc',
    description: '读取质检报告（refresh=1 强制重检，cached=1 只读缓存）',
    inputSchema: obj({ id: projectId(), refresh: str('设为 1 强制重新质检', { enum: ['0', '1'] }), cached: str('设为 1 只读缓存报告', { enum: ['0', '1'] }) }, ['id']),
    build: args => ({ method: 'GET', path: `${PROJECTS}/${encodeURIComponent(String(args.id))}/qc`, query: { refresh: args.refresh, cached: args.cached } }),
  },
  {
    name: 'zhiying_visual_qa_report',
    page: '项目编辑器 · 质检交付',
    route: 'GET /api/projects/{id}/visual-qa',
    description: '读取渲染后的视觉质检报告（JSON）。指定 file 读取联系表/抽帧等二进制文件时改为返回下载地址，不拉取内容',
    inputSchema: obj({ id: projectId(), jobId: str('渲染任务 ID，省略取最近一次完成的渲染'), file: str('文件名，例如 report.json、contact-sheet.html、preflight/frame-000001.png；指定后返回 URL 而非内容') }, ['id']),
    // 报告本身是 JSON；只有指定 file 才命中 PNG/HTML 等二进制，此时按硬规则返回 URL。
    returnsUrl: args => typeof args.file === 'string' && args.file.length > 0,
    build: args => ({ method: 'GET', path: `${PROJECTS}/${encodeURIComponent(String(args.id))}/visual-qa`, query: { jobId: args.jobId, file: args.file } }),
  },
  {
    name: 'zhiying_subtitles_export',
    page: '项目编辑器 · 成片精修',
    route: 'GET /api/projects/{id}/subtitles',
    description: '导出字幕文件（srt 默认 / vtt / ass）。文件流一律返回下载地址，MCP 不内联内容',
    inputSchema: obj({ id: projectId(), format: str('字幕格式：srt（默认）/ vtt / ass', { enum: ['srt', 'vtt', 'ass'] }) }, ['id']),
    returnsUrl: true,
    build: args => ({ method: 'GET', path: `${PROJECTS}/${encodeURIComponent(String(args.id))}/subtitles`, query: { format: args.format ?? 'srt' } }),
  },
  {
    name: 'zhiying_delivery_create',
    page: '项目编辑器 · 成片精修',
    route: 'POST /api/projects/{id}/delivery',
    description: '创建交付记录（关联导出任务）',
    inputSchema: obj({ id: projectId(), jobId: jobId('导出任务 ID') }, ['id', 'jobId']),
    build: args => ({ method: 'POST', path: `${PROJECTS}/${encodeURIComponent(String(args.id))}/delivery`, json: { jobId: args.jobId } }),
  },
  {
    name: 'zhiying_delivery_get',
    page: '项目编辑器 · 成片精修',
    route: 'GET /api/projects/{id}/delivery/{jobId}',
    description: '读取交付包信息（名称、大小、是否过期）并返回下载地址。始终走 probe=1 的 JSON 分支，绝不把 ZIP 内联进响应',
    inputSchema: obj({ id: projectId(), jobId: jobId('导出任务 ID'), probe: str('保留兼容用：本工具现在始终走探测分支，传不传都返回 JSON + 下载地址', { enum: ['0', '1'] }) }, ['id', 'jobId']),
    // 该路由不带 probe 会直接流式返回 ZIP；强制 probe 保住 404/409/过期语义，
    // 但下载地址必须去掉 probe，否则拿到的是 JSON 而不是包。
    attachUrl: { strip: ['probe'] },
    build: args => ({ method: 'GET', path: `${PROJECTS}/${encodeURIComponent(String(args.id))}/delivery/${encodeURIComponent(String(args.jobId))}`, query: { probe: '1' } }),
  },

  // ----- 备份 ---------------------------------------------------------------
  {
    name: 'zhiying_backup_list',
    page: '项目编辑器 · 备份',
    route: 'GET /api/projects/{id}/backups',
    description: '列出项目备份快照（含大小与锁定状态）',
    inputSchema: obj({ id: projectId() }, ['id']),
    build: args => ({ method: 'GET', path: `${PROJECTS}/${encodeURIComponent(String(args.id))}/backups` }),
  },
  {
    name: 'zhiying_backup_download_url',
    page: '项目编辑器 · 备份',
    route: 'GET /api/projects/{id}/backups?download=',
    description: '返回指定备份快照的下载地址（二进制一律返回 URL，不拉流）。快照不存在或已失效时由客户端 HTTP GET 得到 4xx',
    inputSchema: obj({ id: projectId(), snapshotId: str('要下载的备份快照 ID', { minLength: 1 }) }, ['id', 'snapshotId']),
    returnsUrl: true,
    build: args => ({ method: 'GET', path: `${PROJECTS}/${encodeURIComponent(String(args.id))}/backups`, query: { download: args.snapshotId } }),
  },
  {
    name: 'zhiying_backup_verify',
    page: '项目编辑器 · 备份',
    route: 'GET /api/projects/{id}/backups?verify=',
    description: '校验指定备份快照的完整性',
    inputSchema: obj({ id: projectId(), snapshotId: str('备份快照 ID', { minLength: 1 }) }, ['id', 'snapshotId']),
    build: args => ({ method: 'GET', path: `${PROJECTS}/${encodeURIComponent(String(args.id))}/backups`, query: { verify: args.snapshotId } }),
  },
  {
    name: 'zhiying_backup_create',
    page: '项目编辑器 · 备份',
    route: 'POST /api/projects/{id}/backups',
    description: '立即创建一个项目备份快照',
    inputSchema: obj({ id: projectId() }, ['id']),
    build: args => ({ method: 'POST', path: `${PROJECTS}/${encodeURIComponent(String(args.id))}/backups`, json: {} }),
  },
  {
    name: 'zhiying_backup_restore',
    page: '项目编辑器 · 备份',
    route: 'POST /api/projects/{id}/backups (action=restore)',
    description: '把项目回滚到指定备份快照（覆盖当前内容）。破坏性操作，请在知影页面确认',
    inputSchema: obj({ id: projectId(), snapshotId: str('要恢复的备份快照 ID', { minLength: 1 }), confirm: CONFIRM }, ['id', 'snapshotId']),
    sensitive: true,
    preview: args => ({ summary: '将用备份快照覆盖当前项目的分镜与素材，当前未备份的改动会丢失', affected: [`项目 ${String(args.id)}`, `备份快照 ${String(args.snapshotId)}`] }),
    build: args => ({ method: 'POST', path: `${PROJECTS}/${encodeURIComponent(String(args.id))}/backups`, json: { action: 'restore', snapshotId: args.snapshotId } }),
  },
  {
    name: 'zhiying_backup_duplicate',
    page: '项目编辑器 · 备份',
    route: 'POST /api/projects/{id}/backups (action=duplicate)',
    description: '复制当前项目为一个新项目（先建快照再还原为新项目）',
    inputSchema: obj({ id: projectId() }, ['id']),
    build: args => ({ method: 'POST', path: `${PROJECTS}/${encodeURIComponent(String(args.id))}/backups`, json: { action: 'duplicate' } }),
  },
  {
    name: 'zhiying_backup_lock',
    page: '项目编辑器 · 备份',
    route: 'POST /api/projects/{id}/backups (action=lock)',
    description: '锁定或解锁某个备份快照，防止被自动清理',
    inputSchema: obj({ id: projectId(), snapshotId: str('备份快照 ID', { minLength: 1 }), locked: bool('true 锁定，false 解锁') }, ['id', 'snapshotId', 'locked']),
    build: args => ({ method: 'POST', path: `${PROJECTS}/${encodeURIComponent(String(args.id))}/backups`, json: { action: 'lock', snapshotId: args.snapshotId, locked: args.locked === true } }),
  },
  {
    name: 'zhiying_backup_import',
    page: '首页 dashboard · 恢复项目',
    route: 'POST /api/backups/restore',
    description: '导入 .m2v 备份包并恢复为一个新项目（备份文件 base64，上限 30MB）',
    inputSchema: obj({ file: filePayload('备份包内容') }, ['file']),
    async build(args) {
      const form = new FormData();
      form.set('file', toFile(asRecord(args.file)!, 30 * 1024 * 1024));
      return { method: 'POST', path: '/api/backups/restore', form };
    },
  },

  // ----- 素材 ---------------------------------------------------------------
  {
    name: 'zhiying_asset_upload',
    page: '项目编辑器 · 素材',
    route: 'POST /api/projects/{id}/assets',
    description: '上传图片或音频素材（base64，上限 30MB）。可传 replace 与 scenes 做素材替换',
    inputSchema: obj({
      id: projectId(),
      file: filePayload('素材文件内容'),
      kind: str('素材类型：image（默认）或 audio', { enum: ['image', 'audio'] }),
      replace: str('被替换的素材路径，用于替换场景引用'),
      scenes: arr('仅替换这些场景索引（省略则替换所有引用）', int('场景索引', { minimum: 0 })),
    }, ['id', 'file']),
    async build(args) {
      const form = new FormData();
      form.set('file', toFile(asRecord(args.file)!, 30 * 1024 * 1024));
      form.set('kind', String(args.kind ?? 'image'));
      if (typeof args.replace === 'string' && args.replace) {
        form.set('replace', args.replace);
        if (Array.isArray(args.scenes)) form.set('scenes', JSON.stringify(args.scenes));
      }
      return { method: 'POST', path: `${PROJECTS}/${encodeURIComponent(String(args.id))}/assets`, form };
    },
  },
  {
    name: 'zhiying_asset_restore',
    page: '项目编辑器 · 素材管理',
    route: 'PATCH /api/projects/{id}/assets (action=restore)',
    description: '把已归档的素材恢复为可用状态',
    inputSchema: obj({ id: projectId(), path: str('素材路径', { minLength: 1 }) }, ['id', 'path']),
    build: args => ({ method: 'PATCH', path: `${PROJECTS}/${encodeURIComponent(String(args.id))}/assets`, json: { path: args.path, action: 'restore' } }),
  },
  {
    name: 'zhiying_asset_purge',
    page: '项目编辑器 · 素材管理',
    route: 'PATCH /api/projects/{id}/assets (action=purge)',
    description: '彻底删除已归档素材的文件（不可恢复）。破坏性操作，请在知影页面确认',
    inputSchema: obj({ id: projectId(), path: str('素材路径', { minLength: 1 }), confirm: CONFIRM }, ['id', 'path']),
    sensitive: true,
    preview: idImpact('将彻底删除素材文件，磁盘上不再保留副本', '素材'),
    build: args => ({ method: 'PATCH', path: `${PROJECTS}/${encodeURIComponent(String(args.id))}/assets`, json: { path: args.path, action: 'purge', confirm: true } }),
  },
  {
    name: 'zhiying_asset_delete',
    page: '项目编辑器 · 素材管理',
    route: 'DELETE /api/projects/{id}/assets',
    description: '删除素材记录与文件（被场景或背景音乐引用时会被拒绝）。破坏性操作，请在知影页面确认',
    inputSchema: obj({ id: projectId(), path: str('素材路径', { minLength: 1 }), confirm: CONFIRM }, ['id', 'path']),
    sensitive: true,
    preview: idImpact('将删除素材记录及其磁盘文件', '素材'),
    build: args => ({ method: 'DELETE', path: `${PROJECTS}/${encodeURIComponent(String(args.id))}/assets`, json: { path: args.path } }),
  },
  {
    name: 'zhiying_asset_usage',
    page: '项目编辑器 · 素材管理',
    route: 'GET /api/projects/{id}/assets/usage',
    description: '查询素材被哪些场景引用',
    inputSchema: obj({ id: projectId() }, ['id']),
    build: args => ({ method: 'GET', path: `${PROJECTS}/${encodeURIComponent(String(args.id))}/assets/usage` }),
  },
  {
    name: 'zhiying_asset_from_commons',
    page: '项目编辑器 · 图片搜索',
    route: 'POST /api/projects/{id}/assets/commons',
    description: '把 Wikimedia Commons 搜索结果确认为项目素材',
    inputSchema: obj({ id: projectId(), title: str('图片标题', { minLength: 1 }), attribution: str('署名信息'), confirmed: bool('是否已确认授权信息') }, ['id', 'title']),
    build: args => ({ method: 'POST', path: `${PROJECTS}/${encodeURIComponent(String(args.id))}/assets/commons`, json: { title: args.title, attribution: args.attribution, confirmed: args.confirmed === true } }),
  },

  // ----- 品牌（项目级） ------------------------------------------------------
  {
    name: 'zhiying_brand_apply',
    page: '项目编辑器 · 品牌栏',
    route: 'POST /api/projects/{id}/brand-kit',
    description: '为项目套用 Brand Kit（会重写分镜的品牌快照）',
    inputSchema: obj({ id: projectId(), brandKitId: str('Brand Kit ID', { minLength: 1 }) }, ['id', 'brandKitId']),
    build: args => ({ method: 'POST', path: `${PROJECTS}/${encodeURIComponent(String(args.id))}/brand-kit`, json: { brandKitId: args.brandKitId } }),
  },
  {
    name: 'zhiying_brand_remove',
    page: '项目编辑器 · 品牌栏',
    route: 'DELETE /api/projects/{id}/brand-kit',
    description: '移除项目已套用的品牌，恢复原分镜品牌信息',
    inputSchema: obj({ id: projectId() }, ['id']),
    build: args => ({ method: 'DELETE', path: `${PROJECTS}/${encodeURIComponent(String(args.id))}/brand-kit` }),
  },

  // ----- 任务中心 -----------------------------------------------------------
  {
    name: 'zhiying_task_list',
    page: '任务中心',
    route: 'GET /api/tasks',
    description: '列出任务（含进度、失败原因、重试方式与恢复建议），支持状态/类型/项目筛选',
    inputSchema: obj({
      status: str('状态筛选：active / failed / completed'),
      kind: str('类型筛选：storyboard / tts / render'),
      projectId: str('按项目 ID 筛选'),
      limit: int('返回条数，1-100，默认 30', { minimum: 1, maximum: 100 }),
    }),
    build: args => ({ method: 'GET', path: '/api/tasks', query: { status: args.status, kind: args.kind, projectId: args.projectId, limit: args.limit } }),
  },
  {
    name: 'zhiying_task_recover',
    page: '任务中心 · 检查中断任务',
    route: 'POST /api/tasks/recover',
    description: '扫描并恢复被中断的任务，释放失效的任务占用',
    inputSchema: obj({}),
    build: () => ({ method: 'POST', path: '/api/tasks/recover' }),
  },
  {
    name: 'zhiying_job_get',
    page: '任务中心',
    route: 'GET /api/jobs/{id}',
    description: '读取单个任务的状态、阶段与进度',
    inputSchema: obj({ id: jobId() }, ['id']),
    build: args => ({ method: 'GET', path: `/api/jobs/${encodeURIComponent(String(args.id))}` }),
  },
  {
    name: 'zhiying_job_logs',
    page: '任务中心 · 任务日志',
    route: 'GET /api/jobs/{id}/logs',
    description: '读取任务日志尾部（tail 行数，默认 200）',
    inputSchema: obj({ id: jobId(), tail: int('返回的日志行数', { minimum: 1, maximum: 5000 }) }, ['id']),
    build: args => ({ method: 'GET', path: `/api/jobs/${encodeURIComponent(String(args.id))}/logs`, query: { tail: args.tail } }),
  },
  {
    name: 'zhiying_job_cancel',
    page: '任务中心 · 取消渲染',
    route: 'POST /api/jobs/{id}/cancel',
    description: '取消渲染任务（queued 直接取消；running/paused 进入 cancelling 后在安全点停止）',
    inputSchema: obj({ id: jobId() }, ['id']),
    build: args => ({ method: 'POST', path: `/api/jobs/${encodeURIComponent(String(args.id))}/cancel` }),
  },
  {
    name: 'zhiying_job_retry',
    page: '任务中心 · 重试渲染',
    route: 'POST /api/jobs/{id}',
    description: '重试失败或取消的渲染任务。mode=resume 复用片段缓存；mode=restart 忽略缓存从头渲染（破坏性，需两步确认）',
    inputSchema: obj({ id: jobId(), mode: str('resume（默认）或 restart（从头渲染，需 confirm）', { enum: ['resume', 'restart'] }), allowIssues: bool('存在阻断项时仍继续'), confirmRisks: bool('确认接受渲染风险'), confirm: CONFIRM }, ['id']),
    sensitive: args => args.mode === 'restart',
    preview: idImpact('将忽略已有片段缓存，从头重新渲染', '任务'),
    build: args => ({ method: 'POST', path: `/api/jobs/${encodeURIComponent(String(args.id))}`, json: { mode: args.mode ?? 'resume', allowIssues: args.allowIssues === true, confirmRisks: args.confirmRisks === true } }),
  },
  {
    name: 'zhiying_job_pause',
    page: '任务中心 · 暂停（V1.9.3 #339）',
    route: 'POST /api/jobs/{id}/pause',
    description: '请求暂停任务：执行体在安全点（渲染段边界/语音批次边界）停下并保存进度快照。storyboard 类型不支持暂停',
    inputSchema: obj({ id: jobId() }, ['id']),
    build: args => ({ method: 'POST', path: `/api/jobs/${encodeURIComponent(String(args.id))}/pause` }),
  },
  {
    name: 'zhiying_job_resume',
    page: '任务中心 · 恢复（V1.9.3 #339）',
    route: 'POST /api/jobs/{id}/resume',
    description: '从安全点继续执行已暂停的任务（语音按 audioKey 跳过已完成场景，渲染复用片段缓存）',
    inputSchema: obj({ id: jobId() }, ['id']),
    build: args => ({ method: 'POST', path: `/api/jobs/${encodeURIComponent(String(args.id))}/resume` }),
  },

  // ----- 设置页 -------------------------------------------------------------
  {
    name: 'zhiying_brandkit_list',
    page: '设置页 · 品牌套件',
    route: 'GET /api/settings/brand-kits',
    description: '列出全部 Brand Kit 及数量上限',
    inputSchema: obj({}),
    build: () => ({ method: 'GET', path: '/api/settings/brand-kits' }),
  },
  {
    name: 'zhiying_brandkit_create',
    page: '设置页 · 品牌套件',
    route: 'POST /api/settings/brand-kits',
    description: '新建 Brand Kit（名称、主色、字体、Logo 等）',
    inputSchema: obj({ brandKit: { type: 'object', description: 'Brand Kit 内容，与页面保存表单一致' } }, ['brandKit']),
    build: args => ({ method: 'POST', path: '/api/settings/brand-kits', json: args.brandKit }),
  },
  {
    name: 'zhiying_brandkit_update',
    page: '设置页 · 品牌套件',
    route: 'PATCH /api/settings/brand-kits',
    description: '更新 Brand Kit：update（改字段）/ rename（改名）/ duplicate（复制）/ default（设为默认）',
    inputSchema: obj({ id: str('Brand Kit ID', { minLength: 1 }), action: str('操作：update / rename / duplicate / default', { enum: ['update', 'rename', 'duplicate', 'default'] }), name: str('action=rename 时的新名称'), patch: { type: 'object', description: 'action=update 时要修改的字段' } }, ['id', 'action']),
    build: args => ({ method: 'PATCH', path: '/api/settings/brand-kits', json: { id: args.id, action: args.action, ...(typeof args.name === 'string' ? { name: args.name } : {}), ...(args.patch ? { patch: args.patch } : {}) } }),
  },
  {
    name: 'zhiying_brandkit_delete',
    page: '设置页 · 品牌套件',
    route: 'DELETE /api/settings/brand-kits?id=',
    description: '删除 Brand Kit。破坏性操作，请在知影页面确认',
    inputSchema: obj({ id: str('Brand Kit ID', { minLength: 1 }), confirm: CONFIRM }, ['id']),
    sensitive: true,
    preview: idImpact('将删除该 Brand Kit，已使用它的项目会失去该品牌配置', 'Brand Kit'),
    build: args => ({ method: 'DELETE', path: '/api/settings/brand-kits', query: { id: args.id } }),
  },
  {
    name: 'zhiying_brandkit_logo_upload',
    page: '设置页 · 品牌套件',
    route: 'POST /api/settings/brand-kits/logo',
    description: '上传 Brand Kit 的 Logo 图片（base64）',
    inputSchema: obj({ logo: filePayload('Logo 图片内容') }, ['logo']),
    async build(args) {
      const form = new FormData();
      form.set('logo', toFile(asRecord(args.logo)!, 10 * 1024 * 1024));
      return { method: 'POST', path: '/api/settings/brand-kits/logo', form };
    },
  },
  {
    name: 'zhiying_exportpreset_list',
    page: '设置页 · 导出预设',
    route: 'GET /api/settings/export-presets',
    description: '列出全部导出预设及数量上限',
    inputSchema: obj({}),
    build: () => ({ method: 'GET', path: '/api/settings/export-presets' }),
  },
  {
    name: 'zhiying_exportpreset_create',
    page: '设置页 · 导出预设',
    route: 'POST /api/settings/export-presets',
    description: '新建导出预设（可带 id 覆盖同名预设）',
    inputSchema: obj({ id: str('预设 ID，省略则自动生成'), preset: { type: 'object', description: '预设内容，与页面表单一致' } }, ['preset']),
    build: args => ({ method: 'POST', path: '/api/settings/export-presets', json: { ...(typeof args.id === 'string' ? { id: args.id } : {}), ...(args.preset as object) } }),
  },
  {
    name: 'zhiying_exportpreset_update',
    page: '设置页 · 导出预设',
    route: 'PATCH /api/settings/export-presets',
    description: '更新导出预设：rename（改名）/ duplicate（复制）/ update（改字段）',
    inputSchema: obj({ id: str('预设 ID', { minLength: 1 }), action: str('操作：rename / duplicate / update', { enum: ['rename', 'duplicate', 'update'] }), name: str('action=rename 时的新名称'), preset: { type: 'object', description: 'action=update 时的新字段' } }, ['id', 'action']),
    build: args => ({ method: 'PATCH', path: '/api/settings/export-presets', json: { id: args.id, action: args.action, ...(typeof args.name === 'string' ? { name: args.name } : {}), ...(args.preset ? { preset: args.preset } : {}) } }),
  },
  {
    name: 'zhiying_exportpreset_delete',
    page: '设置页 · 导出预设',
    route: 'DELETE /api/settings/export-presets?id=',
    description: '删除导出预设。破坏性操作，请在知影页面确认',
    inputSchema: obj({ id: str('预设 ID', { minLength: 1 }), confirm: CONFIRM }, ['id']),
    sensitive: true,
    preview: idImpact('将删除该导出预设', '导出预设'),
    build: args => ({ method: 'DELETE', path: '/api/settings/export-presets', query: { id: args.id } }),
  },
  {
    name: 'zhiying_productiontemplate_list',
    page: '设置页 · 制作模板',
    route: 'GET /api/settings/production-templates',
    description: '列出全部制作模板及数量上限',
    inputSchema: obj({}),
    build: () => ({ method: 'GET', path: '/api/settings/production-templates' }),
  },
  {
    name: 'zhiying_productiontemplate_create',
    page: '设置页 · 制作模板',
    route: 'POST /api/settings/production-templates',
    description: '新建制作模板（可带 id 覆盖同名模板）',
    inputSchema: obj({ id: str('模板 ID，省略则自动生成'), template: { type: 'object', description: '模板内容' } }, ['template']),
    build: args => ({ method: 'POST', path: '/api/settings/production-templates', json: { ...(typeof args.id === 'string' ? { id: args.id } : {}), ...(args.template as object) } }),
  },
  {
    name: 'zhiying_productiontemplate_update',
    page: '设置页 · 制作模板',
    route: 'PATCH /api/settings/production-templates',
    description: '更新制作模板：rename / duplicate / default（设为默认）。字段级更新（改语速、步骤开关等）改用 zhiying_productiontemplate_create 并带同 id 覆盖',
    inputSchema: obj({ id: str('模板 ID', { minLength: 1 }), action: str('操作：rename（改名，配 name）/ duplicate（复制）/ default（设为默认）', { enum: ['rename', 'duplicate', 'default'] }), name: str('action=rename 时的新名称') }, ['id', 'action']),
    build: args => ({ method: 'PATCH', path: '/api/settings/production-templates', json: { id: args.id, action: args.action, ...(typeof args.name === 'string' ? { name: args.name } : {}) } }),
  },
  {
    name: 'zhiying_productiontemplate_delete',
    page: '设置页 · 制作模板',
    route: 'DELETE /api/settings/production-templates?id=',
    description: '删除制作模板。破坏性操作，请在知影页面确认',
    inputSchema: obj({ id: str('模板 ID', { minLength: 1 }), confirm: CONFIRM }, ['id']),
    sensitive: true,
    preview: idImpact('将删除该制作模板', '制作模板'),
    build: args => ({ method: 'DELETE', path: '/api/settings/production-templates', query: { id: args.id } }),
  },
  {
    name: 'zhiying_mimo_settings_get',
    page: '设置页 · 语音克隆（在线方案）',
    route: 'GET /api/settings/mimo-tts',
    description: '读取语音克隆设置（默认方案、服务地址、Key 掩码与配置状态）。服务端只返回掩码，永远不回显明文 Key',
    inputSchema: obj({}),
    build: () => ({ method: 'GET', path: '/api/settings/mimo-tts' }),
  },
  {
    name: 'zhiying_mimo_settings_update',
    operatorOnly: '保存语音设置涉及 MiMo 凭据及其发送目标',
    page: '设置页 · 语音克隆（在线方案）',
    route: 'PUT /api/settings/mimo-tts',
    description: '保存在线语音设置涉及凭据，必须在知影设置页面确认；此工具不会执行写入',
    inputSchema: obj({
      defaultProvider: str('默认克隆方案：local 或 mimo', { enum: ['local', 'mimo'] }),
      baseUrl: str('在线服务地址（含协议与端口）'),
      apiKey: str('MiMo API Key。省略表示不修改，传空串表示清除'),
    }),
    build: args => ({
      method: 'PUT',
      path: '/api/settings/mimo-tts',
      json: {
        ...(args.defaultProvider !== undefined ? { defaultProvider: args.defaultProvider } : {}),
        ...(args.baseUrl !== undefined ? { baseUrl: args.baseUrl } : {}),
        ...(Object.prototype.hasOwnProperty.call(args, 'apiKey') ? { apiKey: args.apiKey ?? '' } : {}),
      },
    }),
  },
  {
    name: 'zhiying_mimo_connection_test',
    operatorOnly: '连接测试会向配置的目标发送 MiMo 凭据',
    page: '设置页 · 语音克隆（在线方案）',
    route: 'POST /api/settings/mimo-tts/test',
    description: '在线语音连接测试须在知影设置页面确认凭据发送目标；此工具不会发送请求',
    inputSchema: obj({}),
    build: () => ({ method: 'POST', path: '/api/settings/mimo-tts/test' }),
  },

  // ----- #344 制作模板补充工具（get / extract / export / import） -----
  {
    name: 'zhiying_productiontemplate_get',
    page: '设置页 · 制作模板',
    route: 'GET /api/settings/production-templates?id=',
    description: '按 ID 读取单个制作方案（缺省 list 返回全部）。不存在返回 404',
    inputSchema: obj({ id: str('制作方案 ID', { minLength: 1 }) }, ['id']),
    build: args => ({ method: 'GET', path: '/api/settings/production-templates', query: { id: args.id } }),
  },
  {
    name: 'zhiying_productiontemplate_extract',
    page: '设置页 · 制作模板',
    route: 'POST /api/projects/{id}/production-template/extract',
    description: '从当前项目的分镜配置提取为制作方案（201 返回 template）。name 省略时由服务端用项目提取名；项目无分镜返回 409',
    inputSchema: obj({ id: projectId(), name: str('新方案名称（可选，省略用项目提取名）', { maxLength: 40 }), renderPreset: str('渲染预设：full / draft', { enum: ['full', 'draft'] }) }, ['id']),
    build: args => ({
      method: 'POST',
      path: `${PROJECTS}/${encodeURIComponent(String(args.id))}/production-template/extract`,
      json: { ...(typeof args.name === 'string' && args.name ? { name: args.name } : {}), ...(args.renderPreset ? { renderPreset: args.renderPreset } : {}) },
    }),
  },
  {
    name: 'zhiying_productiontemplate_export',
    page: '设置页 · 制作模板',
    route: 'GET /api/settings/production-templates/export',
    description: '导出制作方案为 JSON 信封（format/formatVersion/exportedAt/templates），敏感字段（apiKey/token/secret 等）已深度剔除。不带 id 导出全部',
    inputSchema: obj({ id: str('只导出该方案；省略则导出全部') }),
    build: args => ({ method: 'GET', path: '/api/settings/production-templates/export', query: { id: args.id } }),
  },
  {
    name: 'zhiying_productiontemplate_import',
    page: '设置页 · 制作模板',
    route: 'POST /api/settings/production-templates/import',
    description: '导入制作方案（信封或 {templates:[...]}）。formatVersion>1 拒绝；重名自动加「副本」；返回 imported 与 skipped 及原因',
    inputSchema: obj({
      envelope: { type: 'object', description: '导出得到的信封 {format,formatVersion,exportedAt,templates}' },
      templates: arr('或直接给出模板数组', { type: 'object' }),
    }),
    validate: args => (args.envelope || Array.isArray(args.templates) ? null : '必须提供 envelope 或 templates 之一'),
    build: args => ({
      method: 'POST',
      path: '/api/settings/production-templates/import',
      json: args.envelope ? args.envelope : { templates: args.templates },
    }),
  },

  // ----- #470 免模型体验项目 -----
  {
    name: 'zhiying_demo_status',
    page: '首页 dashboard · 体验项目（#470）',
    route: 'GET /api/demo',
    description: '探测体验项目示例包是否可用：available/missing（示例缺件）与 render.ok/missing（渲染组件缺失，不拦打开）。缺件时返回 422 + 中文缺项清单',
    inputSchema: obj({}),
    build: () => ({ method: 'GET', path: '/api/demo' }),
  },
  {
    name: 'zhiying_demo_open',
    page: '首页 dashboard · 体验项目（#470）',
    route: 'POST /api/demo/open',
    description: '打开体验项目：复制示例为一个全新的独立项目（新 ID、素材全拷贝、不引用原件），201 返回 {id,name,status:awaiting_review}。每次打开都是干净副本，可重复调用；示例缺件返回 422 + missing',
    inputSchema: obj({}),
    build: () => ({ method: 'POST', path: '/api/demo/open' }),
  },

  // ----- #342 人工审核节点（四节点挂起/批准/开关） -----
  {
    name: 'zhiying_review_state',
    page: '项目编辑器 · 人工审核（#342）',
    route: 'GET /api/projects/{id}/review',
    description: '读取项目人工审核状态：none/awaiting/approved/rejected，awaiting 时带 kind（文案/分镜/素材/成片）、requestedAt、reason，终态带最近一次 record',
    inputSchema: obj({ id: projectId() }, ['id']),
    build: args => ({ method: 'GET', path: `${PROJECTS}/${encodeURIComponent(String(args.id))}/review` }),
  },
  {
    name: 'zhiying_review_decide',
    page: '项目编辑器 · 人工审核（#342）',
    route: 'POST /api/projects/{id}/review',
    description: '对挂起的审核节点作出裁决：approve 批准并继续任务链、reject 拒绝并停止、modify 修改后继续。仅 awaiting 可操作，重复批准返回 409 already_reviewed；批准与任务续跑是同一原子决定',
    inputSchema: obj({
      id: projectId(),
      action: str('裁决：approve（批准并继续）/ reject（拒绝并停止）/ modify（修改后继续）', { enum: ['approve', 'reject', 'modify'] }),
      note: str('备注（可选，≤200 字，只存动作摘要不存项目正文）'),
    }, ['id', 'action']),
    build: args => ({
      method: 'POST',
      path: `${PROJECTS}/${encodeURIComponent(String(args.id))}/review`,
      json: { action: args.action, ...(typeof args.note === 'string' && args.note ? { note: args.note } : {}) },
    }),
  },
  {
    name: 'zhiying_review_config_get',
    page: '项目编辑器 · 人工审核（#342）',
    route: 'GET /api/projects/{id}/review/config',
    description: '读取四个人工审核节点开关（script/storyboard/assets/final，默认全关）',
    inputSchema: obj({ id: projectId() }, ['id']),
    build: args => ({ method: 'GET', path: `${PROJECTS}/${encodeURIComponent(String(args.id))}/review/config` }),
  },
  {
    name: 'zhiying_review_config_set',
    page: '项目编辑器 · 人工审核（#342）',
    route: 'PUT /api/projects/{id}/review/config',
    description: '更新人工审核节点开关：只需给出要改的节点（可部分给出，服务端补齐其余位），未知节点或非布尔值返回 400 不静默剥离',
    inputSchema: obj({
      id: projectId(),
      nodes: { type: 'object', description: '节点开关（可部分）：{"script":true,"storyboard":false,"assets":true,"final":false}' },
    }, ['id', 'nodes']),
    build: args => ({ method: 'PUT', path: `${PROJECTS}/${encodeURIComponent(String(args.id))}/review/config`, json: { nodes: args.nodes } }),
  },

  // ----- #343 批量视频生产 -----
  {
    name: 'zhiying_batch_submit',
    page: '任务中心 · 批量渲染（#343）',
    route: 'POST /api/batches',
    description: '提交批量渲染：N 个项目参数组入现有渲染队列，201 返回 {batch,rejected}。部分非法项逐条 rejected、合法项照常入批；全部拒绝 400 不落盘。失败隔离：单个子任务失败不阻断批次',
    inputSchema: obj({
      items: arr('子任务列表（1..50 项），每项 {projectId, preset?}；批内重复项目/无分镜/已有在途渲染的项会被逐条 rejected', { type: 'object', description: '{projectId: 项目 ID（必填）, preset: full（默认）或 draft}' }, { minItems: 1, maxItems: 50 }),
      name: str('批次名称（≤60 字，缺省按时间自动生成）', { maxLength: 60 }),
      priority: int('优先级 -100..100（默认 0，越大越先跑）', { minimum: -100, maximum: 100 }),
      concurrency: int('并发上限 1..8（默认 1，沿用 worker 单并发）', { minimum: 1, maximum: 8 }),
      templateId: str('套用制作方案 ID（须 steps.render 开启，否则整单 400 step_disabled）'),
      allowIssues: bool('允许带导出警告继续渲染（默认 false）'),
      confirmRisks: bool('确认接受渲染风险（默认 false）'),
    }, ['items']),
    build: args => ({
      method: 'POST',
      path: '/api/batches',
      json: {
        items: args.items,
        ...(typeof args.name === 'string' && args.name ? { name: args.name } : {}),
        ...(args.priority !== undefined ? { priority: args.priority } : {}),
        ...(args.concurrency !== undefined ? { concurrency: args.concurrency } : {}),
        ...(typeof args.templateId === 'string' && args.templateId ? { templateId: args.templateId } : {}),
        ...(args.allowIssues === true ? { allowIssues: true } : {}),
        ...(args.confirmRisks === true ? { confirmRisks: true } : {}),
      },
    }),
  },
  {
    name: 'zhiying_batch_status',
    page: '任务中心 · 批量渲染（#343）',
    route: 'GET /api/batches/{id}',
    description: '读取批次详情与汇总：子任务逐项状态（pending/queued/running/completed/failed/cancelled）、summary 计数与 outputPath；读取即触发对账与调度自愈，重启后可直接恢复。不存在返回 404',
    inputSchema: obj({ id: str('批次 ID', { minLength: 1 }) }, ['id']),
    build: args => ({ method: 'GET', path: `/api/batches/${encodeURIComponent(String(args.id))}` }),
  },
  {
    name: 'zhiying_batch_cancel',
    page: '任务中心 · 批量渲染（#343）',
    route: 'POST /api/batches/{id}/cancel',
    description: '取消批次：只取消未开始的子任务（pending/queued），已在跑的继续跑完——running 无损。返回取消后的 {batch}',
    inputSchema: obj({ id: str('批次 ID', { minLength: 1 }) }, ['id']),
    build: args => ({ method: 'POST', path: `/api/batches/${encodeURIComponent(String(args.id))}/cancel` }),
  },
  {
    name: 'zhiying_batch_retry',
    page: '任务中心 · 批量渲染（#343）',
    route: 'POST /api/batches/{id}/retry',
    description: '重试批次：只把失败的子任务放回队列并立即尝试释放，成功与已取消的原样保留（不重复渲染）。返回重试后的 {batch}',
    inputSchema: obj({ id: str('批次 ID', { minLength: 1 }) }, ['id']),
    build: args => ({ method: 'POST', path: `/api/batches/${encodeURIComponent(String(args.id))}/retry` }),
  },

  {
    name: 'zhiying_pronunciation_get',
    page: '设置页 · 读音规则',
    route: 'GET /api/settings/pronunciation',
    description: '读取自定义读音规则表',
    inputSchema: obj({}),
    build: () => ({ method: 'GET', path: '/api/settings/pronunciation' }),
  },
  {
    name: 'zhiying_pronunciation_update',
    page: '设置页 · 读音规则',
    route: 'PUT /api/settings/pronunciation',
    description: '整体替换读音规则表（多音字、同音字的自定义读音规则）',
    inputSchema: obj({ rules: { type: 'object', description: '读音规则对象，与页面导出的格式一致' } }, ['rules']),
    build: args => ({ method: 'PUT', path: '/api/settings/pronunciation', json: args.rules }),
  },
  {
    name: 'zhiying_voice_setting_get',
    page: '设置页 · 通用声音',
    route: 'GET /api/settings/voice',
    description: '读取全局默认声音配置',
    inputSchema: obj({}),
    build: () => ({ method: 'GET', path: '/api/settings/voice' }),
  },
  {
    name: 'zhiying_voice_setting_update',
    page: '设置页 · 通用声音',
    route: 'POST /api/settings/voice',
    description: '设置全局默认声音（上传参考音频与转录）',
    inputSchema: obj({ transcript: str('参考音频的准确转录', { minLength: 1 }), audio: filePayload('参考音频内容') }, ['transcript']),
    async build(args) {
      const form = new FormData();
      form.set('transcript', String(args.transcript));
      const file = asRecord(args.audio);
      if (file) form.set('audio', toFile(file, 20 * 1024 * 1024));
      return { method: 'POST', path: '/api/settings/voice', form };
    },
  },
  {
    name: 'zhiying_scene_template_list',
    page: '编辑器工具 · 可复用场景模板',
    route: 'GET /api/templates',
    description: '列出已保存的可复用场景模板',
    inputSchema: obj({}),
    build: () => ({ method: 'GET', path: '/api/templates' }),
  },
  {
    name: 'zhiying_scene_template_create',
    page: '编辑器工具 · 可复用场景模板',
    route: 'POST /api/templates',
    description: '把当前场景保存为可复用模板（media 类型不支持）',
    inputSchema: obj({ name: str('模板名称，最多 50 字符', { maxLength: 50 }), scene: { type: 'object', description: '场景对象，与分镜中的场景结构一致' } }, ['name', 'scene']),
    build: args => ({ method: 'POST', path: '/api/templates', json: { name: args.name, scene: args.scene } }),
  },

  // ----- 系统 / 环境 ---------------------------------------------------------
  {
    name: 'zhiying_environment_check',
    page: '环境自检页',
    route: 'GET /api/environment',
    description: '环境自检：本地 Ollama 服务、Python 服务、模型、FFmpeg、磁盘与端口占用',
    inputSchema: obj({}),
    build: () => ({ method: 'GET', path: '/api/environment' }),
  },
  {
    name: 'zhiying_models_list',
    page: '环境自检页 · 模型',
    route: 'GET /api/models',
    description: '列出本机可用模型及其状态',
    inputSchema: obj({}),
    build: () => ({ method: 'GET', path: '/api/models' }),
  },
  {
    name: 'zhiying_health_check',
    page: '系统健康（V1.9.3 #346）',
    route: 'GET /api/health',
    description: '聚合健康检查：web、python、worker 心跳与 version；单项 5 秒超时降级为标记，接口自身不抛错',
    inputSchema: obj({}),
    build: () => ({ method: 'GET', path: '/api/health' }),
  },
  {
    name: 'zhiying_commons_search',
    page: '编辑器工具 · 图片搜索',
    route: 'GET /api/commons/search',
    description: '在 Wikimedia Commons 搜索可授权图片',
    inputSchema: obj({ q: str('搜索关键词', { minLength: 1 }) }, ['q']),
    build: args => ({ method: 'GET', path: '/api/commons/search', query: { q: args.q } }),
  },
  {
    name: 'zhiying_system_capabilities',
    page: '首页 dashboard · 能力探测',
    route: 'GET /api/capabilities',
    description: '探测本机能力（如是否支持保留原页画面的 PPT 导入）',
    inputSchema: obj({}),
    build: () => ({ method: 'GET', path: '/api/capabilities' }),
  },

  // ----- #338 一键全自动视频生成（编排，不新建后端能力） -----
  {
    name: 'zhiying_auto_plan',
    page: '一键全自动 · 计划',
    route: 'POST /api/projects（仅生成计划，不发请求）',
    description: '按创作约束生成执行计划（纯校验，无副作用）：逐项标注每个约束是「强制」还是「仅记录+原因」，并列出将要执行的 5 个步骤与所用接口。先看计划再 zhiying_auto_start',
    inputSchema: obj(AUTO_INPUT_SCHEMA),
    execute: async args => {
      const validated = validateAutoInput(args);
      if (!validated.ok) return fail(ERROR_CODES.invalidArguments, `参数校验失败：${validated.errors.join('；')}`, { errors: validated.errors });
      return ok(buildAutoPlan(validated.input));
    },
  },
  {
    name: 'zhiying_auto_start',
    page: '一键全自动 · 执行',
    route: 'POST /api/projects',
    description: '一键全自动：建项目并驱动「资料→分镜→语音→渲染→导出」全链，无需打开页面。返回 planId、projectId 与当前阶段；用 zhiying_auto_status 轮询直到拿到成品路径',
    inputSchema: obj(AUTO_INPUT_SCHEMA),
    execute: async (args, ctx) => {
      const validated = validateAutoInput(args);
      if (!validated.ok) return fail(ERROR_CODES.invalidArguments, `参数校验失败：${validated.errors.join('；')}`, { errors: validated.errors });
      const plan = buildAutoPlan(validated.input);

      const form = new FormData();
      form.set('name', validated.input.name ?? `一键生成 ${plan.planId}`);
      form.set('text', resolveSourceText(validated.input));
      form.set('styleId', validated.input.styleId ?? 'minimal-tech');
      form.set('aspectRatio', validated.input.aspectRatio ?? '16:9');
      form.set('importMode', 'rebuild');
      form.set('generationMode', 'standard');
      form.set('preferLocalAI', 'false');
      form.set('brandKitId', '');

      const created = await ctx.api.request('POST', '/api/projects', { form, timeoutMs: LONG_TIMEOUT_MS });
      if (!created.ok) return created;
      const projectId = (created.data as { id?: unknown } | null)?.id;
      if (typeof projectId !== 'string' || !projectId) {
        return fail(ERROR_CODES.httpError, '创建项目成功但服务端未返回项目 ID', {});
      }
      ctx.auto?.track(projectId, plan);
      const state = await advanceAutoRun(ctx, projectId, plan);
      if ('error' in state) return fail(ERROR_CODES.httpError, state.error, { projectId });
      return ok({ projectId, planId: plan.planId, plan, state });
    },
  },
  {
    name: 'zhiying_auto_status',
    page: '一键全自动 · 状态',
    route: 'GET /api/projects/{id}',
    description: '查询一键生成进度并顺带推进一步（幂等）：返回当前步骤、阶段 running/completed/failed、真实失败原因与成品路径/下载地址。可反复轮询，完成或失败后自动停止驱动',
    inputSchema: obj({ projectId: str('项目 ID', { minLength: 1 }), ...AUTO_INPUT_SCHEMA }, ['projectId']),
    execute: async (args, ctx) => {
      const projectId = String(args.projectId ?? '');
      if (!projectId) return fail(ERROR_CODES.invalidArguments, '缺少必填参数 projectId');

      // Prefer constraints the caller repeats, then what `start` registered here,
      // and finally a safe default — never one that silently allows render risks.
      let plan: import('./auto.js').AutoPlan;
      const supplied = validateAutoInput(args);
      if (supplied.ok) plan = buildAutoPlan(supplied.input);
      else plan = ctx.auto?.planOf(projectId) ?? buildAutoPlan({});

      const state = await advanceAutoRun(ctx, projectId, plan);
      if ('error' in state) return fail(ERROR_CODES.httpError, state.error, { projectId });
      if (state.phase === 'running') ctx.auto?.track(projectId, plan);
      else ctx.auto?.untrack(projectId);
      return ok(state);
    },
  },

  // ----- #370 DryRun 计划预览（零副作用） -----
  {
    name: 'zhiying_dryrun_plan',
    page: 'DryRun 计划预览（#370）',
    route: 'POST /api/plan/dryrun',
    description:
      '零副作用预览执行计划：有序步骤+依赖+将创建/修改对象+可复用产物+外部调用+资源估算（估不了标 unknown）+风险与未知项，附 diagnostics（缺模型/文件/权限、循环依赖、参数冲突）。'
      + '只读档即可调用；不建 job、不写文件、不发起任何生成或收费调用。返回的 fingerprint 用于确认执行时绑定（10 分钟过期，参数或环境变化需重新预览）',
    inputSchema: obj({
      workflow: str('工作流类型', { enum: ['auto-video', 'batch', 'template-apply', 'review-resume'] }),
      inputs: { type: 'object', description: '该工作流的入参；与计划契约的 inputs 同源，参与指纹计算' },
      projectId: str('涉及的项目 ID（单项目类工作流必填，用于权限与状态摘要）'),
    }, ['workflow', 'inputs']),
    // §7：预览只需只读能力，readonly 档必须能看计划。
    capability: 'read',
    execute: async (args, ctx) => {
      assertReadOnly('POST', DRYRUN_PREVIEW_ENDPOINT);

      const requested = String(args.workflow ?? '');
      const inputs = args.inputs && typeof args.inputs === 'object' && !Array.isArray(args.inputs)
        ? (args.inputs as Record<string, unknown>)
        : {};

      const preview = await ctx.api.request('POST', '/api/plan/dryrun', {
        json: {
          workflow: { kind: requested, version: '1' },
          inputs,
          ...(typeof args.projectId === 'string' && args.projectId ? { projectId: args.projectId } : {}),
          planContractVersion: PLAN_CONTRACT_VERSION,
        },
        timeoutMs: resolveTimeoutMs(args[TIMEOUT_ARGUMENT], undefined),
      });
      if (!preview.ok) return preview;

      // 结构校验 + 指纹自校验：任何一侧的 schema/算法漂移都在这里暴露，
      // 而不是等到执行时才失败。
      const plan = preview.data;
      const shape = validatePlanShape(plan);
      if (!shape.valid) {
        return fail(ERROR_CODES.httpError, `计划引擎返回的计划不符合契约：${shape.errors.join('；')}`, { errors: shape.errors });
      }
      const typed = plan as import('./dryrun.js').DryRunPlan;
      const expected = planFingerprint(typed);
      if (typed.fingerprint !== expected) {
        return fail(
          ERROR_CODES.httpError,
          '计划指纹与本地重算结果不一致：Web 与 MCP 的指纹算法或计划契约版本不一致，请核对 planContractVersion',
          { reported: typed.fingerprint, recomputed: expected, planContractVersion: typed.planContractVersion },
        );
      }
      // 自检信号不进返回体：指纹不一致时上面已直接报错，能返回即自校验通过；
      // 附加字段会污染回传契约（服务端 TOP_KEYS 精确校验）。
      return ok({ ...typed, planContractVersion: PLAN_CONTRACT_VERSION });
    },
  },
  {
    name: 'zhiying_dryrun_execute',
    page: 'DryRun 计划执行（#370）',
    route: 'POST /api/plan/dryrun/execute',
    description:
      '执行已确认的 DryRun 计划：把 zhiying_dryrun_plan 返回的完整 plan 对象原样回传。服务端执行前按同源数据重算指纹——改参或环境变化→plan_stale、过期→plan_expired、含阻断错误→plan_has_errors、同一计划只执行一次→already_executed。'
      + '按 workflow 分发：auto-video/batch 建项目并排队分镜链，template-apply 应用制作方案，review-resume 批准即原子续跑。MCP 不再执行已预览的计划；请在知影页面手动完成对应操作',
    inputSchema: obj({
      plan: { type: 'object', description: '预览返回的完整计划对象（原样回传，必须含 fingerprint/expiresAt/diagnostics；服务端执行前会按当前状态重算比对）' },
      confirm: CONFIRM,
    }, ['plan']),
    sensitive: true,
    // #455 机器不变量：带 confirm 门的工具必须归 delete 档（破坏性类，需 destructive token），
    // 不做 capability 覆盖；§7 的动态 maxCapabilityOf(plan) 留待下版再议。
    preview: args => {
      const plan = args.plan as { workflow?: { kind?: unknown }; inputs?: Record<string, unknown> } | undefined;
      const kind = typeof plan?.workflow?.kind === 'string' ? plan.workflow.kind : '未知工作流';
      const inputs = plan?.inputs ?? {};
      const affected: string[] = [];
      if (typeof inputs.topic === 'string' && inputs.topic) affected.push(`主题：${inputs.topic.slice(0, 40)}`);
      if (typeof inputs.projectId === 'string' && inputs.projectId) affected.push(`项目：${inputs.projectId}`);
      if (Array.isArray(inputs.items)) affected.push(`批次子任务：${inputs.items.length} 项`);
      return { summary: `将按已确认计划执行「${kind}」，创建/修改对象与预览一致；执行后该计划不可重放`, affected };
    },
    build: args => {
      // 双保险：预览已不附加 verified（#370 QA 缺陷修复），此处仍剥离以防任何调用方
      // 自行拼入非契约字段——服务端 assertPlanShape 按 TOP_KEYS 精确校验会 400 plan_invalid。
      const plan = { ...(args.plan as Record<string, unknown>) };
      delete plan.verified;
      return { method: 'POST', path: '/api/plan/dryrun/execute', json: { plan } };
    },
  },

  // ----- #341 参数推荐与执行前校验（纯计算，零副作用） -----
  {
    name: 'zhiying_param_recommend',
    page: '参数推荐（#341）',
    route: 'POST /api/projects/{id}/param/recommend',
    description:
      '按内容类型+预算+约束生成可解释的模型/参数方案：有序候选、每个候选的依据（rationale）、落选候选的被拒理由（capability_mismatch/budget_exceeded/provider_excluded/out-ranked）、首选不可用时的降级记录、用户 override 的 from→to 明细（不静默替换）。'
      + '纯计算：不发起任何模型调用、不写库；计价三态与 #347 账本同口径（本机 estimated 0、无条目 unknown 不折 0）',
    inputSchema: obj({
      projectId: projectId(),
      contentType: str('内容类型', { enum: [...PARAM_CONTENT_TYPES] }),
      stage: str('用途阶段（storyboard/voice/render…），仅记录进方案文案'),
      estimatedTokenIn: int('费用预估的输入 token 假设（默认 2048）', { minimum: 0 }),
      estimatedTokenOut: int('费用预估的输出 token 假设（默认 4096）', { minimum: 0 }),
      constraints: obj({
        providerId: str('限定 provider，其余候选以 provider_excluded 落选'),
        requireCapabilities: arr('额外硬性能力要求', str('能力', { enum: [...LLM_CAPABILITIES] })),
        preferredModel: str('首选模型：`model` 或 `providerId:model`；缺省为配置默认模型'),
      }),
      overrides: arr('用户覆盖（作用于选定方案并逐条记录，不静默替换）', obj({
        field: str('覆盖字段', { enum: ['temperature', 'maxOutputTokens', 'numCtx'] }),
        value: num('覆盖值'),
      }, ['field', 'value'])),
    }, ['projectId', 'contentType']),
    // 纯计算无副作用，readonly 档必须能拿方案（#455 阶梯，循 zhiying_dryrun_plan 先例）。
    capability: 'read',
    build: args => ({
      method: 'POST',
      path: `/api/projects/${encodeURIComponent(String(args.projectId))}/param/recommend`,
      json: {
        contentType: args.contentType,
        ...(typeof args.stage === 'string' && args.stage ? { stage: args.stage } : {}),
        ...(args.estimatedTokenIn !== undefined ? { estimatedTokenIn: args.estimatedTokenIn } : {}),
        ...(args.estimatedTokenOut !== undefined ? { estimatedTokenOut: args.estimatedTokenOut } : {}),
        ...(args.constraints !== undefined ? { constraints: args.constraints } : {}),
        ...(args.overrides !== undefined ? { overrides: args.overrides } : {}),
      },
    }),
  },
  {
    name: 'zhiying_param_validate',
    page: '参数推荐（#341）',
    route: 'POST /api/projects/{id}/param/validate',
    description:
      '执行前校验：模型可用性（以 LLM 配置声明为准，不发起探测）、参数合法性（temperature 0-2、maxOutputTokens 1-65536、numCtx 正整数）、预算（按 token 假设预估费用 vs 剩余额度，超限 budget_exceeded）。'
      + '纯计算：不发起任何模型调用、不写库；unknown 计价不判预算而是给 warning 明示（不折 0）',
    inputSchema: obj({
      projectId: projectId(),
      model: str('待校验的模型名', { minLength: 1 }),
      providerId: str('可选：限定 provider 查找'),
      params: obj({
        temperature: num('采样温度（0-2）'),
        maxOutputTokens: int('最大输出 tokens（1-65536）', { minimum: 1, maximum: 65536 }),
        numCtx: int('上下文窗口（正整数）', { minimum: 1 }),
      }),
      contentType: str('可选：内容类型，用于能力缺失警告', { enum: [...PARAM_CONTENT_TYPES] }),
      estimatedTokenIn: int('费用预估的输入 token 假设（默认 2048）', { minimum: 0 }),
      estimatedTokenOut: int('费用预估的输出 token 假设（默认 4096）', { minimum: 0 }),
    }, ['projectId', 'model']),
    // 同上：纯校验，readonly 档可调。
    capability: 'read',
    build: args => ({
      method: 'POST',
      path: `/api/projects/${encodeURIComponent(String(args.projectId))}/param/validate`,
      json: {
        model: args.model,
        ...(typeof args.providerId === 'string' && args.providerId ? { providerId: args.providerId } : {}),
        ...(args.params !== undefined ? { params: args.params } : {}),
        ...(args.contentType !== undefined ? { contentType: args.contentType } : {}),
        ...(args.estimatedTokenIn !== undefined ? { estimatedTokenIn: args.estimatedTokenIn } : {}),
        ...(args.estimatedTokenOut !== undefined ? { estimatedTokenOut: args.estimatedTokenOut } : {}),
      },
    }),
  },

  // ----- #347 资源成本管理：账本读取（read 档）+ 预算写操作（sensitive → delete 档） -----
  {
    name: 'zhiying_cost_summary',
    page: '项目编辑器 · 资源成本（#347）',
    route: 'GET /api/projects/{id}/costs/summary',
    description: '项目费用汇总：预算（limitUsd/strategy/三态花费/剩余/使用率/confirm 续行窗口截止）、按阶段明细（actual/estimated/unknownCalls 分列，unknown 严格 null 不折 0）、总量（calls/ok/failed/retried）。只读，不发起任何模型调用',
    inputSchema: obj({ id: projectId() }, ['id']),
    build: args => ({ method: 'GET', path: `${PROJECTS}/${encodeURIComponent(String(args.id))}/costs/summary` }),
  },
  {
    name: 'zhiying_cost_calls',
    page: '项目编辑器 · 资源成本（#347）',
    route: 'GET /api/projects/{id}/costs/calls',
    description: '费用明细分页：page/pageSize（1..100，越界或非法返回 400 invalid_page，不静默截断）、stage/taskId 筛选；返回 items/page/pageSize/total。每行含 costBasis 三态、costAmount（unknown 为 null）、costNote 计价依据，响应不含任何凭证。只读',
    inputSchema: obj({
      id: projectId(),
      page: int('页码（≥1，默认 1）', { minimum: 1 }),
      pageSize: int('每页条数（1..100，默认 50），越界 400 invalid_page', { minimum: 1, maximum: 100 }),
      stage: str('按阶段筛选（extracting/analyzing/storyboarding/voice/render…）'),
      taskId: str('按 Job.id 筛选'),
    }, ['id']),
    build: args => {
      const query = new URLSearchParams();
      if (args.page !== undefined) query.set('page', String(args.page));
      if (args.pageSize !== undefined) query.set('pageSize', String(args.pageSize));
      if (typeof args.stage === 'string' && args.stage) query.set('stage', args.stage);
      if (typeof args.taskId === 'string' && args.taskId) query.set('taskId', args.taskId);
      const suffix = query.toString();
      return { method: 'GET', path: `${PROJECTS}/${encodeURIComponent(String(args.id))}/costs/calls${suffix ? `?${suffix}` : ''}` };
    },
  },
  {
    name: 'zhiying_budget_set',
    page: '项目编辑器 · 资源成本（#347）',
    route: 'PUT /api/projects/{id}/budget',
    description: '设置/清除项目预算：limitUsd=null 清除；strategy=stop（超限新调用 402 budget_exceeded 拦截）或 confirm（超限 409，需先 confirm 开 10 分钟续行窗口）。重设预算使既有续行窗口立即失效并落 BudgetEvent(kind=set) 审计。改变后续所有调用的放行边界，按破坏性操作处理',
    inputSchema: obj({
      id: projectId(),
      // limitUsd 不进 required：校验器把 null 视为「缺必填」，而 null正是清除预算的合法入参；
      // 省略时由服务端 400 invalid_budget 兜底，传 null 直接放行到 PUT。
      limitUsd: { type: 'number', minimum: 0, description: '预算限额（≥0）；传 null 清除预算（服务端语义，校验器对 null 跳过子校验）' },
      currency: str('币种代码（三位大写字母，默认 USD）', { minLength: 3, maxLength: 3 }),
      strategy: str('超限策略：stop（默认，直接 402）/ confirm（可确认续行）', { enum: ['stop', 'confirm'] }),
      confirm: CONFIRM,
    }, ['id']),
    sensitive: true,
    preview: args => ({
      summary: args.limitUsd === null
        ? '将清除该项目的预算：之后的调用不再受预算拦截'
        : `将把项目预算设为 ${String(args.limitUsd)}（策略 ${typeof args.strategy === 'string' ? args.strategy : 'stop'}），重设会使既有续行窗口立即失效`,
      affected: [`项目 ${String(args.id)}`],
    }),
    build: args => ({
      method: 'PUT',
      path: `${PROJECTS}/${encodeURIComponent(String(args.id))}/budget`,
      json: {
        limitUsd: args.limitUsd as number | null,
        ...(typeof args.currency === 'string' && args.currency ? { currency: args.currency } : {}),
        ...(typeof args.strategy === 'string' && args.strategy ? { strategy: args.strategy } : {}),
      },
    }),
  },
  {
    name: 'zhiying_budget_confirm',
    page: '项目编辑器 · 资源成本（#347）',
    route: 'POST /api/projects/{id}/budget/confirm',
    description: '超限确认：为 confirm 策略项目开启 10 分钟续行窗口（validUntil=now+10min，持久化重启有效；过期或预算重设即失效，授权绑定项目不跨项目）。stop 策略返回 409 budget_strategy_stop、未设预算返回 400 budget_not_configured。改变后续放行边界，按破坏性操作处理',
    inputSchema: obj({
      id: projectId(),
      note: str('备注（可选，≤200 字，仅存动作摘要不存项目正文）', { maxLength: 200 }),
      confirm: CONFIRM,
    }, ['id']),
    sensitive: true,
    preview: () => ({
      summary: '将开启 10 分钟预算续行窗口：窗口内超限调用放行，过期或预算重设即恢复拦截',
      affected: [],
    }),
    build: args => ({
      method: 'POST',
      path: `${PROJECTS}/${encodeURIComponent(String(args.id))}/budget/confirm`,
      json: typeof args.note === 'string' && args.note ? { note: args.note } : {},
    }),
  },

  // ----- #372 知识生成质量基准库（P3）：按 #455 给档，不设 delete 档工具 -----
  {
    name: 'zhiying_bench_datasets',
    page: '质量基准库（#372）',
    route: 'GET /api/bench/datasets',
    description: '列出内置版本化脱敏基准数据集：版本、样本数、datasetHash、六类覆盖、错误诱导类型覆盖与变更记录。只读，不调用模型。',
    inputSchema: obj({}),
    build: () => ({ method: 'GET', path: '/api/bench/datasets' }),
  },
  {
    name: 'zhiying_bench_dataset_get',
    page: '质量基准库（#372）',
    route: 'GET /api/bench/datasets/{id}',
    description: '查看某个版本数据集的完整样本（本机单用户可见金标；金标不进入模型输入）。未知版本返回 dataset_not_found。只读不调用模型。',
    inputSchema: obj({
      datasetVersion: str('数据集版本，例如 1.1.0', { minLength: 1 }),
    }, ['datasetVersion']),
    build: args => ({ method: 'GET', path: `/api/bench/datasets/${encodeURIComponent(String(args.datasetVersion))}` }),
  },
  {
    name: 'zhiying_bench_run_status',
    page: '质量基准库（#372）',
    route: 'GET /api/bench/runs/{id}',
    description: '查看基准运行状态/进度/报告/是否可续跑；省略 runId 时列出全部运行摘要（门禁结论、人工复核状态）。磁盘为 running 但进程已重启 → interrupted。只读。',
    inputSchema: obj({
      runId: str('运行 ID；省略则列出全部运行'),
    }),
    build: args => (typeof args.runId === 'string' && args.runId
      ? { method: 'GET', path: `/api/bench/runs/${encodeURIComponent(args.runId)}` }
      : { method: 'GET', path: '/api/bench/runs' }),
  },
  {
    name: 'zhiying_bench_run',
    page: '质量基准库（#372）',
    route: 'POST /api/bench/runs',
    description: '创建并后台运行基准（仅本地 Ollama，会真实调用模型；返回 202 + runId，用 zhiying_bench_run_status 轮询）。默认数据集 v1.1.0、提示词 bench-zh-direct@1、seed 42、cold、repeats=1（仅支持 1）。execute 档（readonly/export 档不可执行）。',
    inputSchema: obj({
      model: str('本地 Ollama 模型名，例如 qwen3:4b', { minLength: 1 }),
      runId: str('可选：自定义 runId（已存在则 409 run_exists，不覆盖）'),
      datasetVersion: str('可选：数据集版本，缺省当前版本 1.1.0'),
      promptId: str('可选：提示词 ID，缺省 bench-zh-direct'),
      promptVersion: str('可选：提示词版本，缺省 1'),
      promptTemplate: str('可选：提示词模板，必须包含 {{input}} 占位符'),
      configType: str('可选：配置差异类型', { enum: ['model', 'prompt', 'params'] }),
      label: str('可选：配置展示名'),
      cacheState: str('可选：cold（默认，每模型前卸载）/ warm', { enum: ['cold', 'warm'] }),
      gateVersion: str('可选：使用已保存的阈值表版本（例如 qa-1）；缺省内置默认阈值'),
      repeats: int('可选：重复次数，当前仅支持 1；多次请分别起 run', { minimum: 1, maximum: 1 }),
      params: obj({
        temperature: num('采样温度 0–2（默认 0）', { minimum: 0, maximum: 2 }),
        topP: num('topP 0–1（默认 1）', { minimum: 0, maximum: 1 }),
        topK: int('topK 0–1000', { minimum: 0, maximum: 1000 }),
        numCtx: int('上下文窗口 128–131072（默认 4096）', { minimum: 128, maximum: 131072 }),
        maxTokens: int('最大输出 tokens 1–32768（默认 512）', { minimum: 1, maximum: 32768 }),
        timeoutMs: int('单样本超时 1000–600000ms（默认 120000）', { minimum: 1000, maximum: 600000 }),
        seed: int('固定随机种子（默认 42）', { minimum: -2147483648, maximum: 2147483647 }),
      }),
      baseUrl: str('可选：本机 Ollama 端点（仅允许 127.0.0.1 / localhost / ::1；缺省 http://127.0.0.1:11434）'),
    }, ['model']),
    // #455 任务执行类：会真实调用模型跑基准，readonly/export 必须被拒；不加 capability 之外的敏感门，无 delete 档工具。
    capability: 'execute',
    build: args => ({
      method: 'POST',
      path: '/api/bench/runs',
      json: {
        model: args.model,
        ...(typeof args.runId === 'string' && args.runId ? { runId: args.runId } : {}),
        ...(typeof args.datasetVersion === 'string' && args.datasetVersion ? { datasetVersion: args.datasetVersion } : {}),
        ...(typeof args.promptId === 'string' && args.promptId ? { promptId: args.promptId } : {}),
        ...(typeof args.promptVersion === 'string' && args.promptVersion ? { promptVersion: args.promptVersion } : {}),
        ...(typeof args.promptTemplate === 'string' && args.promptTemplate ? { promptTemplate: args.promptTemplate } : {}),
        ...(typeof args.configType === 'string' && args.configType ? { configType: args.configType } : {}),
        ...(typeof args.label === 'string' && args.label ? { label: args.label } : {}),
        ...(typeof args.cacheState === 'string' && args.cacheState ? { cacheState: args.cacheState } : {}),
        ...(typeof args.gateVersion === 'string' && args.gateVersion ? { gateVersion: args.gateVersion } : {}),
        ...(typeof args.repeats === 'number' ? { repeats: args.repeats } : {}),
        ...(args.params !== undefined ? { params: args.params } : {}),
        ...(typeof args.baseUrl === 'string' && args.baseUrl ? { baseUrl: args.baseUrl } : {}),
      },
    }),
  },
  {
    name: 'zhiying_bench_cancel',
    page: '质量基准库（#372）',
    route: 'POST /api/bench/runs/{id}/cancel',
    description: '取消正在执行的基准运行：停止后续样本、保留已完成结果、manifest/report 标 cancelled 且不参与通过。运行不在执行中返回 409 run_not_active。execute 档。',
    inputSchema: obj({
      runId: str('运行 ID', { minLength: 1 }),
    }, ['runId']),
    capability: 'execute',
    build: args => ({ method: 'POST', path: `/api/bench/runs/${encodeURIComponent(String(args.runId))}/cancel` }),
  },
  {
    name: 'zhiying_bench_resume',
    page: '质量基准库（#372）',
    route: 'POST /api/bench/runs/{id}/resume',
    description: '续跑中断（进程重启）/取消/部分完成的运行：同配置同数据集，跳过已完成样本、不重复计样本；仅 interrupted/cancelled/partial 可续跑，否则 409 run_not_resumable。execute 档。',
    inputSchema: obj({
      runId: str('运行 ID', { minLength: 1 }),
      baseUrl: str('可选：本机 Ollama 端点（仅回环地址）'),
    }, ['runId']),
    capability: 'execute',
    build: args => ({
      method: 'POST',
      path: `/api/bench/runs/${encodeURIComponent(String(args.runId))}/resume`,
      ...(typeof args.baseUrl === 'string' && args.baseUrl ? { json: { baseUrl: args.baseUrl } } : {}),
    }),
  },
  {
    name: 'zhiying_bench_report',
    page: '质量基准库（#372）',
    route: 'GET /api/bench/runs/{id}/report',
    description: '取某次运行的报告：format=json（默认）返回机器可读 report.json（指标/覆盖/门禁/人工复核汇总）；format=md 返回同一口径的人读 Markdown。报告未生成返回 409 report_not_ready。只读。',
    inputSchema: obj({
      runId: str('运行 ID', { minLength: 1 }),
      format: str('报告格式', { enum: ['json', 'md'] }),
    }, ['runId']),
    build: args => ({
      method: 'GET',
      path: `/api/bench/runs/${encodeURIComponent(String(args.runId))}/report`,
      ...(typeof args.format === 'string' ? { query: { format: args.format } } : {}),
    }),
  },
  {
    name: 'zhiying_bench_compare',
    page: '质量基准库（#372）',
    route: 'POST /api/bench/compare',
    description: '对比基线 run 与 1–5 个候选 run（同 datasetHash 才可比较，否则 409 dataset_mismatch）：质量/耗时/资源并排、退化/改进清单、人工复核 pending 如实标注；纯计算不落盘、不调用模型，readonly 档可调。',
    inputSchema: obj({
      baselineRunId: str('基线运行 ID', { minLength: 1 }),
      candidateRunIds: arr('候选运行 ID 列表（1–5 个，不可与基线相同或重复）', str('运行 ID', { minLength: 1 }), { minItems: 1, maxItems: 5 }),
      compareId: str('可选：对比 ID'),
    }, ['baselineRunId', 'candidateRunIds']),
    // 纯计算无副作用（不写 comparisons/ 文件），循 zhiying_param_recommend 先例 read 覆盖 POST 默认。
    capability: 'read',
    build: args => ({
      method: 'POST',
      path: '/api/bench/compare',
      json: {
        baselineRunId: args.baselineRunId,
        candidateRunIds: args.candidateRunIds,
        ...(typeof args.compareId === 'string' && args.compareId ? { compareId: args.compareId } : {}),
      },
    }),
  },
  {
    name: 'zhiying_bench_rate',
    page: '质量基准库（#372）',
    route: 'POST /api/bench/ratings',
    description: '录入人工评分（evaluatorKind=human）或模型裁判评分（evaluatorKind=model，须带 promptHash）：0–5 分或 null=unknown，至少一个有效维度分；同评价者同样本不可重复评；落盘后重算报告与人工复核门（未覆盖/未仲裁分歧 → pending_review，不报 pass）。write 档。',
    inputSchema: obj({
      runId: str('运行 ID', { minLength: 1 }),
      sampleId: str('样本 ID，例如 td-004', { minLength: 1 }),
      ratingId: str('可选：评分 ID（缺省自动生成）'),
      evaluatorKind: str('评价者类型', { enum: ['human', 'model'] }),
      evaluatorId: str('评价者代号（不记真实身份）', { minLength: 1 }),
      evaluatorVersion: str('可选：评价者版本'),
      promptHash: str('模型裁判必填：提示词/模型哈希'),
      scores: obj({
        fidelity: num('来源忠实性 0–5 分；unknown 可省略'),
        omission: num('遗漏 0–5 分；unknown 可省略'),
        readability: num('可读性 0–5 分；unknown 可省略'),
      }),
      note: str('可选：备注'),
    }, ['runId', 'sampleId', 'evaluatorKind', 'evaluatorId', 'scores']),
    build: args => ({
      method: 'POST',
      path: '/api/bench/ratings',
      json: {
        runId: args.runId,
        sampleId: args.sampleId,
        ...(typeof args.ratingId === 'string' && args.ratingId ? { ratingId: args.ratingId } : {}),
        evaluator: {
          kind: args.evaluatorKind,
          id: args.evaluatorId,
          ...(typeof args.evaluatorVersion === 'string' && args.evaluatorVersion ? { version: args.evaluatorVersion } : {}),
          ...(typeof args.promptHash === 'string' && args.promptHash ? { promptHash: args.promptHash } : {}),
        },
        scores: args.scores,
        ...(typeof args.note === 'string' && args.note ? { note: args.note } : {}),
      },
    }),
  },
  {
    name: 'zhiying_bench_gates_get',
    page: '质量基准库（#372）',
    route: 'GET /api/bench/gates',
    description: '列出全部版本化阈值表（含内置默认 1.0.0）；指定 version 取单个版本（不存在 404 gate_not_found）。只读。',
    inputSchema: obj({
      version: str('可选：阈值表版本，例如 qa-1'),
    }),
    build: args => ({
      method: 'GET',
      path: '/api/bench/gates',
      ...(typeof args.version === 'string' && args.version ? { query: { version: args.version } } : {}),
    }),
  },
  {
    name: 'zhiying_bench_gates',
    page: '质量基准库（#372）',
    route: 'PUT /api/bench/gates',
    description: '保存版本化阈值表（version + thresholds 至少一项）：可覆盖 structurePassRateMin/sourceFidelityMin/omissionRateMax/knownErrorRecallMin/falseAlarmRateMax（0–1）、latencyP95MaxMs、humanReviewMinCoverage（0–1）、conflictThreshold（0–5）；未知键/越界 400 invalid_gate；写 gates/<version>.json。write 档（非 delete 档）。',
    inputSchema: obj({
      version: str('阈值表版本（字母数字开头，允许 . _ -，最长 41）', { minLength: 1 }),
      thresholds: obj({
        structurePassRateMin: num('结构成功率下限 0–1', { minimum: 0, maximum: 1 }),
        sourceFidelityMin: num('来源忠实性下限 0–1', { minimum: 0, maximum: 1 }),
        omissionRateMax: num('遗漏率上限 0–1', { minimum: 0, maximum: 1 }),
        knownErrorRecallMin: num('已知错误召回率下限 0–1', { minimum: 0, maximum: 1 }),
        falseAlarmRateMax: num('误报率上限 0–1', { minimum: 0, maximum: 1 }),
        latencyP95MaxMs: num('推理 P95 耗时上限（毫秒，>0）'),
        humanReviewMinCoverage: num('人工复核最低覆盖率 0–1（启用后覆盖不足 → pending_review）', { minimum: 0, maximum: 1 }),
        conflictThreshold: num('人工双评分歧阈值 0–5', { minimum: 0, maximum: 5 }),
      }),
    }, ['version', 'thresholds']),
    build: args => ({ method: 'PUT', path: '/api/bench/gates', json: { version: args.version, thresholds: args.thresholds } }),
  },

  // ----- #373 生成过程可复现记录（manifest） -----
  {
    name: 'zhiying_manifest_get',
    page: '项目编辑器 · 生成记录（#373）',
    route: 'GET /api/projects/{id}/manifests/{mid}',
    description: '读取生成过程可复现记录：带 manifestId 返回十项字段全量（来源指纹/revision/模型版本/提示词模板版本/参数/种子/工具摘要/产物指纹/软件版本/依赖配置，缺失一律显式 unknown）；省略 manifestId 返回该项目分页列表（items/page/pageSize/total，createdAt 倒序，pageSize 上限 100）',
    inputSchema: obj({
      id: projectId(),
      manifestId: str('manifest ID；省略则返回该项目的分页列表'),
      page: int('列表页码（≥1，省略 1）', { minimum: 1 }),
      pageSize: int('每页条数（1-100，省略 20）', { minimum: 1, maximum: 100 }),
    }, ['id']),
    build: args => (typeof args.manifestId === 'string' && args.manifestId
      ? { method: 'GET', path: `${PROJECTS}/${encodeURIComponent(String(args.id))}/manifests/${encodeURIComponent(args.manifestId)}` }
      : {
          method: 'GET',
          path: `${PROJECTS}/${encodeURIComponent(String(args.id))}/manifests`,
          query: {
            ...(args.page !== undefined ? { page: args.page } : {}),
            ...(args.pageSize !== undefined ? { pageSize: args.pageSize } : {}),
          },
        }),
  },
  {
    name: 'zhiying_manifest_export',
    page: '项目编辑器 · 生成记录（#373）',
    route: 'GET /api/projects/{id}/manifests/{mid}/export',
    description: '导出单条 manifest 为 JSON 信封（format/formatVersion/exportedAt/manifest）：按键名深度脱敏（密钥类整值替换）+ 字符串 300 字截断，不含密钥与完整敏感提示词；带 attachment 下载头',
    inputSchema: obj({
      id: projectId(),
      manifestId: str('要导出的 manifest ID', { minLength: 1 }),
    }, ['id', 'manifestId']),
    build: args => ({
      method: 'GET',
      path: `${PROJECTS}/${encodeURIComponent(String(args.id))}/manifests/${encodeURIComponent(String(args.manifestId))}/export`,
    }),
  },
  {
    name: 'zhiying_manifest_rerun',
    page: '项目编辑器 · 生成记录（#373）',
    route: 'POST /api/projects/{id}/manifests/{mid}/rerun',
    description: '按 manifest 发起重跑，先回差异清单（模型/提示词/参数/来源四类逐项对照）。dryRun 省略或 true 只出差异、零副作用；显式 dryRun:false 才执行——执行前原成片先快照到新路径，失败不覆盖原成片（extract/storyboard 返 202+rerun.jobId，场景级同步返回结果）',
    inputSchema: obj({
      id: projectId(),
      manifestId: str('要重跑的 manifest ID', { minLength: 1 }),
      dryRun: bool('true（省略即 true）只出差异；显式 false 才真正发起重跑'),
    }, ['id', 'manifestId']),
    build: args => ({
      method: 'POST',
      path: `${PROJECTS}/${encodeURIComponent(String(args.id))}/manifests/${encodeURIComponent(String(args.manifestId))}/rerun`,
      json: { dryRun: args.dryRun !== false },
    }),
  },

  // ----- #345 统一质量审核与局部修复 -----
  {
    name: 'zhiying_quality_audit',
    page: '质量审核（#345）',
    route: 'GET /api/projects/{id}/quality/audit',
    description:
      '统一质量审核（只读）：字幕/读音/音画同步/素材缺失/黑屏/音频/内容匹配七类检查归一为 QualityFinding（位置/类型/证据/修复建议）。'
      + 'checker 不可用一律标 unknown 并写入 checkerVersions（LLM 失败、#371 音素级未就绪、渲染帧证据未接入），未检出 ≠ 已检测；不写任何业务数据',
    inputSchema: obj({
      projectId: projectId(),
      phase: str('审核阶段：preflight（默认，静态+实测）或 post-render（渲染后）', { enum: ['preflight', 'post-render'] }),
    }, ['projectId']),
    build: args => ({
      method: 'GET',
      path: `/api/projects/${encodeURIComponent(String(args.projectId))}/quality/audit`,
      ...(args.phase ? { query: { phase: args.phase } } : {}),
    }),
  },
  {
    name: 'zhiying_quality_fix',
    page: '质量审核（#345）',
    route: 'POST /api/projects/{id}/quality/fix',
    description:
      '授权后执行局部修复：按 findingKeys 定向修复（只动命中场景/语音），修复前磁盘快照，复审出现任何新增 error 即真回滚到快照，重试至 maxRetries（默认 2，上限 5），'
      + '结果如实报告（fixed/manual_needed/failed/unknown/skipped）。需操作者确认（两步确认门）',
    inputSchema: obj({
      projectId: projectId(),
      findingKeys: arr('要修复的 finding key 列表（来自 audit 报告，须全部命中基线）', str('finding key', { minLength: 1 })),
      maxRetries: int('最大重试次数（1-5，默认 2）', { minimum: 1, maximum: 5 }),
      phase: str('与 audit 一致的阶段（默认 preflight）', { enum: ['preflight', 'post-render'] }),
      confirm: CONFIRM,
    }, ['projectId', 'findingKeys']),
    sensitive: true,
    preview: args => ({
      summary: `将对 ${Array.isArray(args.findingKeys) ? args.findingKeys.length : 0} 条质量 finding 执行定向修复；修复前自动落盘快照，复审新增 error 即回滚`,
      affected: ['命中场景的分镜/语音（仅定向改动）', '修复前后各一次全量复审'],
    }),
    build: args => ({
      method: 'POST',
      path: `/api/projects/${encodeURIComponent(String(args.projectId))}/quality/fix`,
      json: {
        findingKeys: args.findingKeys,
        ...(args.maxRetries !== undefined ? { maxRetries: args.maxRetries } : {}),
        ...(args.phase !== undefined ? { phase: args.phase } : {}),
      },
    }),
  },
];

// ---------------------------------------------------------------------------
// Public registry: every tool carries the optional `timeoutMs` argument so the
// schema clients see (tools/list) and the schema validation runs against are the
// same object, and every tool in LONG_RUNNING_TOOLS gets the 600s default.
// ---------------------------------------------------------------------------

/**
 * Tools whose upstream endpoint waits synchronously for minutes of local work
 * (voice synthesis, LLM scene regeneration, OCR, render preflight, backup IO).
 * Short tools keep the 30s default so a dead service still fails fast.
 */
export const LONG_RUNNING_TOOLS: readonly string[] = [
  'zhiying_voice_generate',
  'zhiying_voice_preview',
  'zhiying_voice_profile_create',
  'zhiying_scene_regenerate',
  'zhiying_source_pages_update',
  'zhiying_render_start',
  'zhiying_qc_report',
  'zhiying_backup_import',
  'zhiying_backup_restore',
  // #373：场景级 rerun 同步等待本地 LLM 重生成（storyboard/extract 分支是 202 快速返回）
  'zhiying_manifest_rerun',
];

export const TOOLS: ToolDef[] = RAW_TOOLS.map(tool => ({
  ...tool,
  inputSchema: withTimeoutArgument(tool.inputSchema),
  ...(LONG_RUNNING_TOOLS.includes(tool.name) ? { timeoutMs: LONG_TIMEOUT_MS } : {}),
}));

// ---------------------------------------------------------------------------
// Helpers used by several multipart tools
// ---------------------------------------------------------------------------

/** Decode a base64 payload into a File, refusing anything over `maxBytes`. */
export function toFile(payload: Record<string, unknown>, maxBytes: number): File {
  const name = String(payload.name ?? '').trim() || 'upload.bin';
  const base64 = String(payload.base64 ?? '');
  if (!base64) throw new Error('文件内容为空');
  const buffer = Buffer.from(base64, 'base64');
  // base64 decodes leniently, so verify the caller did not send something much
  // smaller than advertised before allocating more memory.
  if (!buffer.length) throw new Error('文件内容不是有效的 base64 编码');
  if (buffer.length > maxBytes) throw new Error(`文件超过 ${Math.floor(maxBytes / 1024 / 1024)} MB 上限，请改用页面上传`);
  return new File([buffer], name);
}

export function findTool(name: string): ToolDef | undefined {
  return TOOLS.find(tool => tool.name === name);
}
