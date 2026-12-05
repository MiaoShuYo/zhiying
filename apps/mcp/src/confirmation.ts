/**
 * Confirmation tokens for destructive tools (#368).
 *
 * The old gate accepted a bare `confirm: true`, which any injected instruction
 * could simply write into the call. This module replaces it with a **server-issued,
 * signed, single-use** token that is bound to:
 *
 * - the exact tool name,
 * - a canonical hash of every argument (so changing a parameter after the
 *   confirmation invalidates it — no bait-and-switch),
 * - a resource scope (`id` / `projectId`) so a confirmation for one project can
 *   never authorise deleting another,
 * - an expiry timestamp (confirmations do not live forever),
 * - a nonce (`jti`) recorded on use, so a captured token cannot be replayed,
 *   concurrently or otherwise.
 *
 * The signature is HMAC-SHA256 over the MCP access token, so a client (or text
 * smuggled through an imported document) can mint neither the signature nor a
 * usable nonce. Verification is fully synchronous: the check and the consume
 * happen in one tick, which is what makes concurrent replay lose.
 *
 * This is a mechanical control — nothing here inspects or classifies prompt text.
 */

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/** How long a confirmation stays valid. Long enough for a human, short enough to matter. */
export const CONFIRM_TOKEN_TTL_MS = 10 * 60_000;

export const CONFIRM_TOKEN_PREFIX = 'v1';

export type ConfirmationClaim = {
  v: number;
  tool: string;
  /** sha256 hex over the canonical argument object (excluding `confirm`). */
  args: string;
  /** Resource scope: the `id`/`projectId` argument, or '' when the tool is global. */
  scope: string;
  /** Client identity the confirmation was issued to (#455): not transferable. */
  clientId: string;
  /** Epoch milliseconds. */
  exp: number;
  /** Single-use nonce. */
  jti: string;
};

export type ConfirmationRejection =
  | 'invalid'
  | 'expired'
  | 'tool'
  | 'scope'
  | 'args'
  | 'client'
  | 'replayed';

export type Verification =
  | { ok: true; claim: ConfirmationClaim }
  | { ok: false; reason: ConfirmationRejection; message: string };

/** Chinese explanations; the client shows these verbatim. */
const REASON_MESSAGES: Record<ConfirmationRejection, string> = {
  invalid: '确认凭据无效，无法验证其签名，请重新发起确认',
  expired: '确认凭据已过期，请重新发起确认',
  tool: '确认凭据与要执行的工具不一致，请重新发起确认',
  scope: '确认凭据绑定的是另一个资源（项目/对象），不能用于本次操作',
  args: '参数与确认时不一致，原确认已失效，请重新发起确认',
  client: '确认凭据是发给另一个客户端的，不能在本客户端使用，请重新发起确认',
  replayed: '该确认凭据已被使用过，不能重复使用，请重新发起确认',
};

/**
 * Deterministic JSON for hashing: object keys sorted, `confirm` excluded (it is
 * the credential itself), `undefined` dropped. Same logical arguments always hash
 * the same, regardless of key order.
 */
export function canonicalArgs(args: Record<string, unknown>): string {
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
  return JSON.stringify(walk(args));
}

const CONFIRM_FIELD = 'confirm';

/** The resource a confirmation is bound to, so it cannot be moved across projects. */
export function scopeOf(args: Record<string, unknown>): string {
  for (const key of ['id', 'projectId']) {
    const value = args[key];
    if (typeof value === 'string' && value) return `${key}:${value}`;
  }
  return '';
}

function hashArgs(args: Record<string, unknown>): string {
  return createHash('sha256').update(canonicalArgs(args), 'utf8').digest('hex');
}

export type ConfirmationGateOptions = {
  ttlMs?: number;
  /** Injected in tests so expiry can be simulated without waiting. */
  clock?: () => number;
};

export type IssuedConfirmation = { token: string; expiresAt: number };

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

  /** Mint a confirmation bound to this tool + these exact arguments + the client. */
  issue(tool: string, args: Record<string, unknown>, clientId = ''): IssuedConfirmation {
    const claim: ConfirmationClaim = {
      v: 1,
      tool,
      args: hashArgs(args),
      scope: scopeOf(args),
      clientId,
      exp: this.clock() + this.ttlMs,
      jti: randomBytes(16).toString('base64url'),
    };
    return { token: this.sign(claim), expiresAt: claim.exp };
  }

  /**
   * Verify and consume in one synchronous step. Because there is no `await`
   * between the validity checks and the `used` write, two concurrent calls with
   * the same token cannot both pass.
   */
  verify(token: unknown, tool: string, args: Record<string, unknown>, clientId = ''): Verification {
    if (typeof token !== 'string' || !token) return { ok: false, reason: 'invalid', message: REASON_MESSAGES.invalid };

    const claim = this.parse(token);
    if (!claim) return { ok: false, reason: 'invalid', message: REASON_MESSAGES.invalid };

    const now = this.clock();
    this.prune(now);

    if (claim.exp <= now) return { ok: false, reason: 'expired', message: REASON_MESSAGES.expired };
    if (claim.tool !== tool) return { ok: false, reason: 'tool', message: REASON_MESSAGES.tool };
    // A confirmation is issued to one client and cannot be carried to another (#455).
    if (claim.clientId !== clientId) return { ok: false, reason: 'client', message: REASON_MESSAGES.client };

    const scope = scopeOf(args);
    if (claim.scope !== scope) return { ok: false, reason: 'scope', message: REASON_MESSAGES.scope };
    if (claim.args !== hashArgs(args)) return { ok: false, reason: 'args', message: REASON_MESSAGES.args };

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

    // Constant-time comparison of the expected signature.
    const expected = Buffer.from(this.signature(payload), 'utf8');
    const actual = Buffer.from(signature, 'utf8');
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;

    try {
      const claim = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as ConfirmationClaim;
      if (!claim || typeof claim !== 'object') return null;
      if (typeof claim.tool !== 'string' || typeof claim.args !== 'string' || typeof claim.scope !== 'string') return null;
      if (typeof claim.clientId !== 'string') return null; // #455: client binding is mandatory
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
