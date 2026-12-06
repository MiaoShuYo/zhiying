/**
 * DryRun plan machinery (#370): read-only audit, plan validation, fingerprint, TTL.
 *
 * The whole point of a preview is that it must not *do* anything. Rather than
 * trusting each call site, every upstream request a preview makes goes through
 * {@link assertReadOnly}, which refuses anything that is not an explicitly
 * allowlisted read (plus the preview endpoint itself). A plan that needs a write
 * to be computed is a bug in the plan, not something to permit.
 *
 * Rulings baked in (PM, 2026-12-05):
 *   ① plan TTL = 10 minutes (same length as the #368 confirmation token)
 *   ② `stateDigest` starts fast: project revision + reusable-artifact list
 *   ③ execution tier stays the static `execute` this round; `maxCapabilityOf(plan)`
 *      is deferred, so `maxCapability` in the plan is informational for now
 *
 * The authoritative plan shape lives in doc/V1.9.4_370_plan.schema.json; the
 * structural checks here are the executable subset of it (no JSON-schema
 * dependency, consistent with src/validate.ts).
 */

import { createHash } from 'node:crypto';
import type { ApiClient } from './api.js';

/** Version of the plan schema itself (independent of the tool contract version). */
export const PLAN_CONTRACT_VERSION = '1.0.0';

/** ① Plans and confirmation tokens share the same 10-minute window. */
export const PLAN_TTL_MS = 10 * 60_000;

/**
 * The one non-GET call a preview may make: asking the web service for the plan.
 * It is side-effect-free by contract and is asserted as such by the web-side test.
 * Stored as a bare path; the method is supplied by the caller of `assertReadOnly`.
 */
export const DRYRUN_PREVIEW_ENDPOINT = '/api/plan/dryrun';

/** Key form of the preview endpoint, matching {@link DRYRUN_READ_ALLOWLIST} entries. */
export const DRYRUN_PREVIEW_KEY = `POST ${DRYRUN_PREVIEW_ENDPOINT}`;

/** Upstream reads a preview is allowed to perform (§5 of the design doc). */
export const DRYRUN_READ_ALLOWLIST: readonly string[] = [
  'GET /api/projects',
  'GET /api/projects/{id}',
  'GET /api/projects/{id}/source',
  'GET /api/projects/{id}/storage',
  'GET /api/projects/{id}/preflight',
  'GET /api/projects/{id}/render-estimate',
  'GET /api/projects/{id}/exports',
  'GET /api/projects/{id}/backups',
  'GET /api/projects/{id}/backups',
  'GET /api/tasks',
  'GET /api/jobs/{id}',
  'GET /api/jobs/{id}/logs',
  'GET /api/environment',
  'GET /api/models',
  'GET /api/health',
  'GET /api/capabilities',
  'GET /api/settings/production-templates',
];

/** Thrown when a preview attempts a write or an unlisted endpoint. */
export class DryRunViolation extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DryRunViolation';
  }
}

/** Strip query/fragment so `GET /api/tasks?limit=10` matches the allowlist entry. */
function routeKey(method: string, path: string): string {
  const withoutQuery = path.split('?')[0]!.split('#')[0]!;
  return `${method.toUpperCase()} ${withoutQuery.startsWith('/') ? withoutQuery : `/${withoutQuery}`}`;
}

/**
 * The structural zero-side-effect guarantee: only allowlisted GETs and the single
 * preview endpoint may be issued. Anything else throws *before* the request is
 * made, so a preview can never mutate state even by accident.
 */
export function assertReadOnly(method: string, path: string): void {
  const key = routeKey(method, path);
  if (key === DRYRUN_PREVIEW_KEY) return;
  if (!key.startsWith('GET ')) {
    throw new DryRunViolation(`DryRun 预览只允许只读请求，拒绝：${key}（预览不得写入任何数据）`);
  }
  if (!DRYRUN_READ_ALLOWLIST.includes(key)) {
    throw new DryRunViolation(`端点不在 DryRun 只读白名单内：${key}。如确需读取，请先更新白名单并说明理由`);
  }
}

/**
 * Wrap a client so every request is audited. The original client is untouched;
 * callers get an object with the same surface that cannot perform writes.
 */
export function auditReadOnlyApi(api: ApiClient): ApiClient {
  const handler: ProxyHandler<ApiClient> = {
    get(target, property, receiver) {
      if (property === 'request') {
        // `async` matters: a synchronous throw here would escape callers that use
        // `await client.request(...)` inside try/catch, and `assert.rejects` in tests.
        return async (method: string, path: string, options?: Record<string, unknown>) => {
          assertReadOnly(method, path);
          return (target.request as (m: string, p: string, o?: Record<string, unknown>) => Promise<unknown>)(method, path, options);
        };
      }
      return Reflect.get(target, property, receiver);
    },
  };
  return new Proxy(api, handler);
}

// ---------------------------------------------------------------------------
// Plan shape + fingerprint
// ---------------------------------------------------------------------------

export type PlanStep = {
  index: number;
  id: string;
  title: string;
  dependsOn: string[];
  action: { method: string; path: string; params: Record<string, unknown> };
  creates: unknown[];
  modifies: unknown[];
  reuses: unknown[];
  external: unknown[];
  estimate: { kind: 'time'; ms: number; basis: string } | { kind: 'unknown'; reason: string };
  risk: 'low' | 'medium' | 'high';
  unknown: string[];
  capability: string;
};

export type DryRunPlan = {
  planContractVersion: string;
  fingerprint: string;
  issuedAt: string;
  expiresAt: string;
  workflow: { kind: string; version: string };
  inputs: Record<string, unknown>;
  stateDigest: string;
  steps: PlanStep[];
  diagnostics: {
    errors: { code: string; message: string; stepId?: string }[];
    warnings: { code: string; message: string; stepId?: string }[];
    missing: { models: string[]; files: string[]; permissions: string[] };
    conflicts: { code: string; message: string }[];
    cycles: string[][];
  };
  sideEffectFree: boolean;
  maxCapability: string;
};

const TOP_REQUIRED = [
  'planContractVersion', 'fingerprint', 'issuedAt', 'expiresAt', 'workflow', 'inputs',
  'stateDigest', 'steps', 'diagnostics', 'sideEffectFree', 'maxCapability',
] as const;

const STEP_REQUIRED = [
  'index', 'id', 'title', 'dependsOn', 'action', 'creates', 'modifies', 'reuses',
  'external', 'estimate', 'risk', 'unknown', 'capability',
] as const;

/**
 * Structural validation of a plan against doc/V1.9.4_370_plan.schema.json.
 * Returns every problem at once so a client fixes its call in one round trip.
 */
export function validatePlanShape(plan: unknown): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  const record = plan && typeof plan === 'object' && !Array.isArray(plan) ? (plan as Record<string, unknown>) : null;
  if (!record) return { valid: false, errors: ['计划必须是 JSON 对象'] };

  for (const key of TOP_REQUIRED) {
    if (record[key] === undefined || record[key] === null) errors.push(`计划缺少字段 ${key}`);
  }
  if (errors.length) return { valid: false, errors };

  if (typeof record.planContractVersion !== 'string' || !/^\d+\.\d+\.\d+$/.test(record.planContractVersion)) {
    errors.push('planContractVersion 不是合法的语义化版本');
  }
  if (typeof record.fingerprint !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(record.fingerprint)) {
    errors.push('fingerprint 格式应为 sha256:<64 位小写十六进制>');
  }
  if (typeof record.stateDigest !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(record.stateDigest)) {
    errors.push('stateDigest 格式应为 sha256:<64 位小写十六进制>');
  }
  if (record.sideEffectFree !== true) errors.push('sideEffectFree 必须为 true（预览零副作用）');
  if (typeof record.issuedAt !== 'string' || Number.isNaN(Date.parse(record.issuedAt))) errors.push('issuedAt 不是合法时间');
  if (typeof record.expiresAt !== 'string' || Number.isNaN(Date.parse(record.expiresAt))) errors.push('expiresAt 不是合法时间');

  const workflow = record.workflow as Record<string, unknown> | undefined;
  if (!workflow || typeof workflow.kind !== 'string' || typeof workflow.version !== 'string') {
    errors.push('workflow 必须包含 kind 与 version');
  }

  if (!Array.isArray(record.steps) || record.steps.length === 0) {
    errors.push('steps 必须是非空数组');
    return { valid: errors.length === 0, errors };
  }

  const seenIds = new Set<string>();
  record.steps.forEach((raw, position) => {
    const step = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
    const label = `steps[${position}]`;
    if (!step) {
      errors.push(`${label} 必须是对象`);
      return;
    }
    for (const key of STEP_REQUIRED) {
      if (step[key] === undefined || step[key] === null) errors.push(`${label} 缺少字段 ${key}`);
    }
    if (typeof step.id !== 'string' || !step.id) errors.push(`${label}.id 必须是非空字符串`);
    else if (seenIds.has(step.id)) errors.push(`${label}.id 重复：${step.id}`);
    else seenIds.add(step.id);

    if (step.index !== position + 1) errors.push(`${label}.index 应为 ${position + 1}（拓扑排序后的连续序号）`);
    if (!Array.isArray(step.dependsOn)) errors.push(`${label}.dependsOn 必须是数组`);

    const action = step.action as Record<string, unknown> | undefined;
    if (!action || typeof action.method !== 'string' || typeof action.path !== 'string' || typeof action.params !== 'object') {
      errors.push(`${label}.action 必须包含 method/path/params`);
    } else if (!action.path.startsWith('/api/')) {
      errors.push(`${label}.action.path 必须是以 /api/ 开头的相对路径`);
    }

    const estimate = step.estimate as Record<string, unknown> | undefined;
    if (!estimate || (estimate.kind !== 'time' && estimate.kind !== 'unknown')) {
      errors.push(`${label}.estimate.kind 只能是 time 或 unknown`);
    } else if (estimate.kind === 'time' && (typeof estimate.ms !== 'number' || typeof estimate.basis !== 'string')) {
      errors.push(`${label}.estimate.kind=time 时必须给出 ms 与 basis（不许给假数字）`);
    } else if (estimate.kind === 'unknown' && typeof estimate.reason !== 'string') {
      errors.push(`${label}.estimate.kind=unknown 时必须给出 reason`);
    }

    if (step.risk !== 'low' && step.risk !== 'medium' && step.risk !== 'high') {
      errors.push(`${label}.risk 只能是 low/medium/high`);
    }
    if (!['read', 'export', 'write', 'execute', 'delete'].includes(String(step.capability))) {
      errors.push(`${label}.capability 取值非法`);
    }
  });

  // 依赖必须指向存在的步骤，且不得自环（成环由 diagnostics.cycles 表达）
  for (const raw of record.steps) {
    const step = raw as Record<string, unknown>;
    for (const dependency of (step.dependsOn as unknown[] | undefined) ?? []) {
      if (typeof dependency !== 'string') {
        errors.push(`steps id=${String(step.id)} 的 dependsOn 含非字符串`);
      } else if (!seenIds.has(dependency)) {
        errors.push(`steps id=${String(step.id)} 依赖了不存在的步骤 ${dependency}`);
      } else if (dependency === step.id) {
        errors.push(`steps id=${String(step.id)} 依赖了自己`);
      }
    }
  }

  const diagnostics = record.diagnostics as Record<string, unknown> | undefined;
  if (!diagnostics || !Array.isArray(diagnostics.errors) || !Array.isArray(diagnostics.warnings)
    || !diagnostics.missing || !Array.isArray(diagnostics.conflicts) || !Array.isArray(diagnostics.cycles)) {
    errors.push('diagnostics 必须包含 errors/warnings/missing/conflicts/cycles');
  }

  return { valid: errors.length === 0, errors };
}

/**
 * Fingerprint over everything that changes what would actually happen.
 *
 * Excluded on purpose: issuedAt/expiresAt (volatile), title/unknown (display only)
 * and diagnostics (a plan with errors cannot be confirmed anyway). Including a
 * field here means "changing it invalidates an already-confirmed plan".
 */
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

/** Deterministic JSON: object keys sorted, `undefined` dropped. */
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

export type FreshnessCheck =
  | { ok: true }
  | { ok: false; reason: 'plan_expired' | 'plan_stale' | 'plan_has_errors'; message: string };

/**
 * Gate before execution: the plan must not be expired, must not carry blocking
 * errors, and its fingerprint must still match a freshly computed one (§4 of the
 * design doc — this is what makes "改了参数/环境变了" require a re-preview).
 */
export function checkPlanFresh(
  plan: DryRunPlan,
  recomputedFingerprint: string,
  now: number = Date.now(),
): FreshnessCheck {
  if (plan.diagnostics?.errors?.length) {
    return {
      ok: false,
      reason: 'plan_has_errors',
      message: `计划存在 ${plan.diagnostics.errors.length} 个阻断错误，不可执行：${plan.diagnostics.errors.map(item => item.message).join('；')}`,
    };
  }
  if (Date.parse(plan.expiresAt) <= now) {
    return { ok: false, reason: 'plan_expired', message: '计划已过期，请重新预览后再确认执行' };
  }
  if (plan.fingerprint !== recomputedFingerprint) {
    return {
      ok: false,
      reason: 'plan_stale',
      message: '计划指纹与当前输入/环境不一致（参数或状态已变化），请重新预览后再确认执行',
    };
  }
  return { ok: true };
}
