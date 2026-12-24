/**
 * Permission tiers and per-tool capability classification (#455).
 *
 * Four tiers, ladder-shaped (approved by PM):
 *
 *   readonly ⊂ export ⊂ readwrite ⊂ destructive
 *
 *   readonly    read state only
 *   export      read + download artifacts (cannot change anything)
 *   readwrite   read + export + create/update + task execution   ← default, zero migration
 *   destructive everything, including the confirm-gated destructive tools
 *
 * The tier of a token comes from the **server-side** registry keyed by the token's
 * hash; a client only ever presents the credential and can never declare its own
 * rights. Classification is rule-based over the registry metadata so a newly added
 * tool is never silently left unprotected.
 */

export type PermissionTier = 'readonly' | 'export' | 'readwrite' | 'destructive';

export type Capability = 'read' | 'export' | 'write' | 'execute' | 'delete';

export const PERMISSION_TIERS: readonly PermissionTier[] = ['readonly', 'export', 'readwrite', 'destructive'];

/** Inclusion ladder — a higher tier grants everything below it. */
export const TIER_LADDER: readonly PermissionTier[] = ['readonly', 'export', 'readwrite', 'destructive'];

const TIER_CAPABILITIES: Record<PermissionTier, readonly Capability[]> = {
  readonly: ['read'],
  export: ['read', 'export'],
  readwrite: ['read', 'export', 'write', 'execute'],
  destructive: ['read', 'export', 'write', 'execute', 'delete'],
};

export function isPermissionTier(value: unknown): value is PermissionTier {
  return typeof value === 'string' && (PERMISSION_TIERS as readonly string[]).includes(value);
}

/** Capabilities a tier grants. */
export function capabilitiesOf(tier: PermissionTier): readonly Capability[] {
  return TIER_CAPABILITIES[tier];
}

/** `true` when `tier` may perform `capability`. */
export function tierAllows(tier: PermissionTier, capability: Capability): boolean {
  return TIER_CAPABILITIES[tier].includes(capability);
}

/** The smallest tier that grants `capability` — used for readable denial messages. */
export function minimumTierFor(capability: Capability): PermissionTier {
  return TIER_LADDER.find(tier => tierAllows(tier, capability)) ?? 'destructive';
}

// ---------------------------------------------------------------------------
// Capability classification
// ---------------------------------------------------------------------------

/**
 * Tools whose whole purpose is handing out an artifact (download URL, export
 * list, subtitle text, delivery package).
 */
const EXPORT_TOOLS = new Set([
  'zhiying_output_url',
  'zhiying_export_list',
  'zhiying_export_validate',
  'zhiying_export_flow',
  'zhiying_delivery_create',
  'zhiying_delivery_get',
  'zhiying_subtitles_export',
  'zhiying_visual_qa_report',
  'zhiying_backup_download_url',
  'zhiying_backup_verify',
  'zhiying_backup_list',
  // 导出类产物：模板信封同样是「拿走一份产物」，只读档不应产生副本
  'zhiying_productiontemplate_export',
  // #373：manifest 导出信封同属「拿走一份产物」
  'zhiying_manifest_export',
]);

/**
 * Tools that start, stop or advance background work rather than editing stored
 * data. They are the "任务执行" class the permission matrix tests.
 */
export const EXECUTE_TOOLS = new Set([
  'zhiying_project_recover',
  'zhiying_project_retry',
  'zhiying_project_apply_template',
  'zhiying_scene_regenerate',
  'zhiying_chapter_retry',
  'zhiying_voice_generate',
  'zhiying_voice_preview',
  'zhiying_render_start',
  'zhiying_preflight_check',
  'zhiying_render_estimate',
  'zhiying_job_cancel',
  'zhiying_job_retry',
  'zhiying_job_pause',
  'zhiying_job_resume',
  'zhiying_task_recover',
  'zhiying_mimo_connection_test',
  'zhiying_auto_start',
  'zhiying_auto_status',
  // #342：裁决会推进/停止任务链（批准=续跑、拒绝=停链），属任务执行类
  'zhiying_review_decide',
  // #343：提交/取消/重试都驱动渲染队列（Chief 档位口径：submit/retry/cancel=execute，status=read）
  'zhiying_batch_submit',
  'zhiying_batch_cancel',
  'zhiying_batch_retry',
  // #373：rerun 发起/推进生成任务链（Chief 档位口径：execute 档，不进 confirm 门；预算门在 #347 侧拦）
  'zhiying_manifest_rerun',
]);

export type ClassifiableTool = {
  name: string;
  /** `METHOD /path…` label used by the registry. */
  route: string;
  /** Destructive tools are confirm-gated (#368). */
  sensitive?: unknown;
  /** Explicit override when the rules would get it wrong. */
  capability?: Capability;
};

function routeMethod(route: string): string {
  const space = route.indexOf(' ');
  return space === -1 ? '' : route.slice(0, space).toUpperCase();
}

/**
 * Which capability a tool requires. Precedence:
 *   explicit override → confirm-gated/DELETE ⇒ delete → **task execution** → GET ⇒ read/export → else write.
 *
 * The execution check must come *before* the GET check: three execution tools are
 * GET-routed (`zhiying_preflight_check`, `zhiying_render_estimate`,
 * `zhiying_auto_status` — the last one actually submits voice/render), and a
 * GET-first order silently downgraded them to read, letting a readonly token drive
 * work. Found by QA in the #455 matrix; see test/permissions.test.ts.
 *
 * Note the `sensitive` predicate case: a conditionally destructive tool (e.g.
 * `zhiying_project_retry` only with `mode=restart`) is classified `delete` for the
 * whole tool, which is the conservative choice — the tier check must never be the
 * thing that lets a dangerous call through.
 */
export function capabilityOf(tool: ClassifiableTool): Capability {
  if (tool.capability) return tool.capability;

  const method = routeMethod(tool.route);
  if (tool.sensitive || method === 'DELETE') return 'delete';
  // Before GET: an execution tool stays an execution tool whatever verb it uses.
  if (EXECUTE_TOOLS.has(tool.name)) return 'execute';
  if (method === 'GET') return EXPORT_TOOLS.has(tool.name) ? 'export' : 'read';
  return 'write';
}

/** Human-readable Chinese label for a capability, used in denial messages. */
export const CAPABILITY_LABELS: Record<Capability, string> = {
  read: '只读',
  export: '导出',
  write: '创建/修改',
  execute: '任务执行',
  delete: '删除/恢复',
};

export function tierLabel(tier: PermissionTier): string {
  return `${tier}（${TIER_CAPABILITIES[tier].map(item => CAPABILITY_LABELS[item]).join('、')}）`;
}
