/**
 * Server-side token registry (#455): tiers, revocation, expiry, resource scope.
 *
 * The registry is the only place a token's rights come from — a client presents a
 * credential and gets back whatever this file says it may do, so a client can never
 * talk its way into a higher tier. Only SHA-256 digests are stored; the raw token
 * exists once, at issuance, and is never written to disk or a log.
 *
 * The file is re-read on **every** verification, which is what makes revocation
 * immediate: the next call after `revokeToken` is refused even if a request is
 * already in flight (the one after it, anyway — an in-flight HTTP call cannot be
 * recalled, and the contract only requires the *next action* to be denied).
 *
 * Backwards compatibility: with no registry file at all, the V1.9.3 behaviour is
 * preserved — the startup token gets `readwrite`, which is exactly the old default.
 */

import { createHash, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isPermissionTier, type PermissionTier } from './permissions.js';

const HERE = dirname(fileURLToPath(import.meta.url));
/** apps/mcp/src → repo root */
const REPO_ROOT = resolve(HERE, '..', '..', '..');

/**
 * Registry location. Overridable so a test (or a second instance) can run against
 * an isolated file instead of the developer's live credentials.
 */
export const DEFAULT_TOKEN_FILE = process.env.ZHIYING_MCP_TOKEN_FILE
  ? resolve(process.env.ZHIYING_MCP_TOKEN_FILE)
  : resolve(REPO_ROOT, 'data', 'settings', 'mcp-tokens.json');

export type TokenRecord = {
  id: string;
  name: string;
  /** SHA-256 hex of the raw token. The raw value is never persisted. */
  sha256: string;
  tier: PermissionTier;
  /** Identifies which MCP client this token belongs to; confirm tokens bind to it. */
  clientId: string;
  /** Restricts the token to these projects; null/absent means every project. */
  projects?: string[] | null;
  createdAt: string;
  expiresAt?: string | null;
  revokedAt?: string | null;
};

export type TokenGrant = {
  id: string;
  name: string;
  tier: PermissionTier;
  clientId: string;
  projects: string[] | null;
  expiresAt: string | null;
};

export type VerifyFailure = 'unknown' | 'revoked' | 'expired';

export type VerifyResult = { ok: true; grant: TokenGrant } | { ok: false; reason: VerifyFailure; message: string };

type RegistryFile = { version: number; tokens: TokenRecord[] };

const FAILURE_MESSAGES: Record<VerifyFailure, string> = {
  unknown: '访问令牌不在服务端注册表中，已拒绝（权限由服务端签发，客户端无法自行声明）',
  revoked: '访问令牌已被撤销，后续调用全部拒绝；如需恢复请重新签发',
  expired: '访问令牌已过期，后续调用全部拒绝；如需继续请重新签发',
};

export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

function constantTimeEquals(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export class TokenRegistry {
  constructor(private readonly filePath: string = DEFAULT_TOKEN_FILE) {}

  get exists(): boolean {
    return existsSync(this.filePath);
  }

  private read(): RegistryFile | null {
    if (!existsSync(this.filePath)) return null;
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as RegistryFile;
      if (!parsed || !Array.isArray(parsed.tokens)) return null;
      return parsed;
    } catch {
      // A corrupt registry must fail closed, not silently grant access.
      return { version: 1, tokens: [] };
    }
  }

  private write(file: RegistryFile): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    writeFileSync(this.filePath, `${JSON.stringify(file, null, 2)}\n`, 'utf8');
  }

  /**
   * Resolve the rights of a presented token.
   *
   * - No registry file → legacy V1.9.3 behaviour (startup token = readwrite).
   * - Registry present → the token must be listed, unrevoked and unexpired.
   */
  verify(presented: string): VerifyResult {
    const file = this.read();
    if (!file) {
      return {
        ok: true,
        grant: { id: 'legacy', name: 'V1.9.3 启动令牌', tier: 'readwrite', clientId: 'legacy', projects: null, expiresAt: null },
      };
    }

    const digest = hashToken(presented);
    const record = file.tokens.find(entry => entry.sha256 && constantTimeEquals(entry.sha256, digest));
    if (!record) return { ok: false, reason: 'unknown', message: FAILURE_MESSAGES.unknown };
    if (record.revokedAt) return { ok: false, reason: 'revoked', message: FAILURE_MESSAGES.revoked };
    if (record.expiresAt && Date.parse(record.expiresAt) <= Date.now()) {
      return { ok: false, reason: 'expired', message: FAILURE_MESSAGES.expired };
    }
    if (!isPermissionTier(record.tier)) {
      return { ok: false, reason: 'unknown', message: '注册表中的权限档位无效，已按最严格方式拒绝' };
    }

    return {
      ok: true,
      grant: {
        id: record.id,
        name: record.name,
        tier: record.tier,
        // Kept verbatim: an empty clientId is a legitimate (if unusual) value and
        // confirm tokens must bind to exactly what the registry says.
        clientId: record.clientId ?? '',
        projects: Array.isArray(record.projects) && record.projects.length ? [...record.projects] : null,
        expiresAt: record.expiresAt ?? null,
      },
    };
  }

  list(): TokenRecord[] {
    return this.read()?.tokens ?? [];
  }

  /** Add a token. `raw` is returned to the caller once and never stored. */
  issue(input: { name: string; tier: PermissionTier; clientId: string; projects?: string[] | null; ttlMs?: number }): { record: TokenRecord; token: string } {
    const token = `mcp_${createHash('sha256').update(`${input.name}:${Date.now()}:${Math.random()}`, 'utf8').digest('base64url').slice(0, 40)}`;
    const record: TokenRecord = {
      id: `tk_${createHash('sha256').update(`${input.name}:${Date.now()}`, 'utf8').digest('hex').slice(0, 12)}`,
      name: input.name,
      sha256: hashToken(token),
      tier: input.tier,
      clientId: input.clientId,
      ...(input.projects && input.projects.length ? { projects: input.projects } : {}),
      createdAt: new Date().toISOString(),
      expiresAt: input.ttlMs ? new Date(Date.now() + input.ttlMs).toISOString() : null,
      revokedAt: null,
    };
    const file = this.read() ?? { version: 1, tokens: [] };
    file.tokens = [...file.tokens.filter(entry => entry.id !== record.id), record];
    this.write(file);
    return { record, token };
  }

  /** Mark a token revoked. Idempotent; the effect is visible to the next verify. */
  revoke(id: string): boolean {
    const file = this.read();
    if (!file) return false;
    let changed = false;
    file.tokens = file.tokens.map(entry => {
      if (entry.id !== id || entry.revokedAt) return entry;
      changed = true;
      return { ...entry, revokedAt: new Date().toISOString() };
    });
    if (changed) this.write(file);
    return changed;
  }
}

/** Shared registry instance used by the running server. */
export const tokenRegistry = new TokenRegistry();
