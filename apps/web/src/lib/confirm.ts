/**
 * Web-side confirmation gate for destructive operations (#368).
 *
 * Independent of the MCP gate: the web API validates its own credential so a
 * bypassed or broken client layer cannot execute a destructive route unbound.
 * A confirmation is a signed, single-use token bound to
 *
 * - the exact operation name,
 * - a canonical hash of every parameter (changing a parameter invalidates it),
 * - a resource scope (`id` / `projectId`) so a confirmation for one project
 *   cannot authorise acting on another,
 * - an expiry timestamp,
 * - a nonce (`jti`) recorded on use, so a captured token cannot be replayed,
 *   concurrently or otherwise.
 *
 * Verification is synchronous: the validity checks and the consume happen in
 * one tick, which is what makes concurrent replay lose.
 *
 * The web API is unauthenticated by design (single user, localhost), so this
 * gate is a binding/expiry/single-use/audit control, not an identity check —
 * the human decision lives in the UI confirm dialogs and the MCP confirm gate.
 * Rejections are written to the audit log without secrets or content.
 */

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { auditEvent } from './audit';

/** How long a confirmation stays valid. Long enough for a human, short enough to matter. */
export const CONFIRM_TOKEN_TTL_MS = 10 * 60_000;

export const CONFIRM_TOKEN_PREFIX = 'v1';

export type ConfirmationClaim = {
  v: number;
  operation: string;
  /** sha256 hex over the canonical parameter object. */
  params: string;
  /** Resource scope: the `id`/`projectId` parameter, or '' for global operations. */
  scope: string;
  /** Epoch milliseconds. */
  exp: number;
  /** Single-use nonce. */
  jti: string;
};

export type ConfirmationRejection =
  | 'missing'
  | 'invalid'
  | 'expired'
  | 'operation'
  | 'scope'
  | 'params'
  | 'replayed';

export type Verification =
  | { ok: true; claim: ConfirmationClaim }
  | { ok: false; reason: ConfirmationRejection; message: string };

/** Chinese explanations; clients show these verbatim. */
const REASON_MESSAGES: Record<ConfirmationRejection, string> = {
  missing: '该操作需要确认凭据：请先携带 confirmationToken 重新发起',
  invalid: '确认凭据无效，无法验证其签名，请重新发起确认',
  expired: '确认凭据已过期，请重新发起确认',
  operation: '确认凭据与要执行的操作不一致，请重新发起确认',
  scope: '确认凭据绑定的是另一个资源（项目/对象），不能用于本次操作',
  params: '参数与确认时不一致，原确认已失效，请重新发起确认',
  replayed: '该确认凭据已被使用过，不能重复使用，请重新发起确认',
};

const CONFIRM_FIELD = 'confirmationToken';

/** Deterministic JSON: keys sorted, `undefined` dropped, `confirmationToken` excluded. */
export function canonicalParams(params: Record<string, unknown>): string {
  const walk = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === 'object') {
      const source = value as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(source).sort()) {
        if (key === CONFIRM_FIELD || source[key] === undefined) continue;
        out[key] = walk(source[key]);
      }
      return out;
    }
    return value;
  };
  return JSON.stringify(walk(params));
}

/** The resource a confirmation is bound to, so it cannot move across projects. */
export function scopeOf(params: Record<string, unknown>): string {
  for (const key of ['id', 'projectId']) {
    const value = params[key];
    if (typeof value === 'string' && value) return `${key}:${value}`;
  }
  return '';
}

function hashParams(params: Record<string, unknown>): string {
  return createHash('sha256').update(canonicalParams(params), 'utf8').digest('hex');
}

export type ConfirmationGateOptions = {
  ttlMs?: number;
  /** Injected in tests so expiry can be simulated without waiting. */
  clock?: () => number;
};

export type IssuedConfirmation = { token: string; expiresAt: number };

/**
 * The HMAC key is persisted under `data/` so a dev-server restart does not
 * invalidate confirmations a user is holding; `M2V_CONFIRM_SECRET` overrides it.
 */
function loadSecret(repoRoot: string): string {
  const fromEnv = process.env.M2V_CONFIRM_SECRET;
  if (fromEnv && fromEnv.length >= 16) return fromEnv;
  const file = resolve(repoRoot, 'data', '.m2v-confirm-secret');
  try {
    if (existsSync(file)) {
      const stored = readFileSync(file, 'utf8').trim();
      if (stored.length >= 16) return stored;
    }
    const generated = randomBytes(32).toString('hex');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, generated, { encoding: 'utf8', mode: 0o600 });
    return generated;
  } catch {
    // Unwritable data dir: fall back to a per-process key. Tokens then die with
    // the process, which is safe (they only ever shorten).
    return randomBytes(32).toString('hex');
  }
}

export class ConfirmationGate {
  private readonly secret: string;
  private readonly ttlMs: number;
  private readonly clock: () => number;
  /** jti -> expiry, pruned lazily. Only consumed nonces are stored. */
  private readonly used = new Map<string, number>();

  constructor(secret: string, options: ConfirmationGateOptions = {}) {
    // Never store an empty key: an empty HMAC key would be a fixed, forgeable signature.
    this.secret = secret || randomBytes(32).toString('hex');
    this.ttlMs = options.ttlMs ?? CONFIRM_TOKEN_TTL_MS;
    this.clock = options.clock ?? Date.now;
  }

  /** Mint a confirmation bound to this operation and these exact parameters. */
  issue(operation: string, params: Record<string, unknown>): IssuedConfirmation {
    const claim: ConfirmationClaim = {
      v: 1,
      operation,
      params: hashParams(params),
      scope: scopeOf(params),
      exp: this.clock() + this.ttlMs,
      jti: randomBytes(16).toString('base64url'),
    };
    return { token: this.sign(claim), expiresAt: claim.exp };
  }

  /**
   * Verify and consume in one synchronous step: no `await` between the
   * validity checks and the `used` write, so two concurrent calls with the
   * same token cannot both pass.
   */
  verify(token: unknown, operation: string, params: Record<string, unknown>): Verification {
    if (typeof token !== 'string' || !token) {
      return { ok: false, reason: 'missing', message: REASON_MESSAGES.missing };
    }
    const claim = this.parse(token);
    if (!claim) return { ok: false, reason: 'invalid', message: REASON_MESSAGES.invalid };

    const now = this.clock();
    this.prune(now);

    if (claim.exp <= now) return { ok: false, reason: 'expired', message: REASON_MESSAGES.expired };
    if (claim.operation !== operation) return { ok: false, reason: 'operation', message: REASON_MESSAGES.operation };

    const scope = scopeOf(params);
    if (claim.scope !== scope) return { ok: false, reason: 'scope', message: REASON_MESSAGES.scope };
    if (claim.params !== hashParams(params)) return { ok: false, reason: 'params', message: REASON_MESSAGES.params };

    if (this.used.has(claim.jti)) return { ok: false, reason: 'replayed', message: REASON_MESSAGES.replayed };

    // Consume immediately — this is the replay guard.
    this.used.set(claim.jti, claim.exp);
    return { ok: true, claim };
  }

  /** Number of consumed nonces currently retained (tests use this). */
  get consumed(): number {
    return this.used.size;
  }

  private sign(claim: ConfirmationClaim): string {
    const payload = Buffer.from(JSON.stringify(claim), 'utf8').toString('base64url');
    return `${CONFIRM_TOKEN_PREFIX}.${payload}.${this.signature(payload)}`;
  }

  private signature(payload: string): string {
    return createHmac('sha256', this.secret).update(payload, 'utf8').digest('base64url');
  }

  private parse(token: string): ConfirmationClaim | null {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [version, payload, signature] = parts as [string, string, string];
    if (version !== CONFIRM_TOKEN_PREFIX || !payload || !signature) return null;

    const expected = Buffer.from(this.signature(payload), 'utf8');
    const actual = Buffer.from(signature, 'utf8');
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;

    try {
      const claim = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as ConfirmationClaim;
      if (!claim || typeof claim !== 'object') return null;
      if (typeof claim.operation !== 'string' || typeof claim.params !== 'string' || typeof claim.scope !== 'string') return null;
      if (typeof claim.exp !== 'number' || typeof claim.jti !== 'string' || !claim.jti) return null;
      return claim;
    } catch {
      return null;
    }
  }

  private prune(now: number): void {
    if (this.used.size < 512) return;
    for (const [jti, exp] of this.used) if (exp <= now) this.used.delete(jti);
  }
}

/** Process-wide gate; repo root is two levels above apps/web. */
export const confirmGate = new ConfirmationGate(loadSecret(resolve(process.cwd(), '../..')));

export type ConfirmationCheck =
  | { ok: true }
  | { ok: false; reason: ConfirmationRejection; message: string; response: Response };

/**
 * Execution-layer check for a destructive route: reads the `x-confirmation`
 * header, verifies it against the operation and the parameters *derived from
 * the request itself*, and on any failure returns a 409 that carries a fresh
 * token bound to those same parameters (two-step, same shape as the MCP gate)
 * plus an audit record.
 */
export function requireConfirmation(
  request: Request,
  operation: string,
  params: Record<string, unknown>,
  impact?: { summary: string; affected?: string[] },
): ConfirmationCheck {
  const token = request.headers.get('x-confirmation');
  const result = confirmGate.verify(token, operation, params);
  if (result.ok) return { ok: true };

  const fresh = confirmGate.issue(operation, params);
  auditEvent({
    operation,
    decision: 'confirmation_denied',
    reason: result.reason,
    scope: scopeOf(params) || undefined,
    source: 'web-api',
  });
  const detail = impact?.affected?.length ? `。影响：${impact.affected.join('、')}` : '';
  const response = Response.json(
    {
      error: `${operation} 是需要确认的操作，因此没有执行（${result.reason}）：${result.message}${detail}`,
      code: 'confirmation_required',
      reason: result.reason,
      operation,
      confirmationToken: fresh.token,
      expiresAt: fresh.expiresAt,
      ...(impact ? { impact } : {}),
    },
    { status: 409 },
  );
  return { ok: false, reason: result.reason, message: result.message, response };
}

/** Audit an *issued* confirmation so the trail shows who asked for what. */
export function auditConfirmationIssued(operation: string, params: Record<string, unknown>): void {
  auditEvent({
    operation,
    decision: 'confirmation_issued',
    scope: scopeOf(params) || undefined,
    source: 'web-api',
  });
}
