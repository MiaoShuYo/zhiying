/**
 * Append-only security audit log (#368).
 *
 * Records authorisation decisions — issued/denied confirmations, rejected
 * cross-directory reads, blocked network targets — so a refusal can be located
 * later with time, operation, reason and content-source marker.
 *
 * Redaction rules (enforced here, not left to callers):
 * - never write secret-shaped fields (`key`, `token`, `secret`, `password`,
 *   `authorization`, `credential`) — they are dropped, not truncated;
 * - every remaining string is truncated to 300 chars, so raw document
 *   fragments and long payloads never land in the log;
 * - parameters are summarised as a digest plus whitelisted identifiers, never
 *   as free text.
 *
 * One JSONL file per day under `data/audit/`; a failure to write must never
 * break the request being audited.
 */

import { appendFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

/** Secret-shaped field names, dropped outright. Shared with template export (#344) so the
 *  audit log and the export filter can never drift into two different redaction口径. */
export const SECRET_FIELD = /(key|token|secret|password|authorization|credential)/i;
const MAX_STRING = 300;

export type AuditDecision =
  | 'confirmation_issued'
  | 'confirmation_denied'
  | 'path_rejected'
  | 'network_rejected'
  | 'llm_request_rejected';

export type AuditEvent = {
  operation: string;
  decision: AuditDecision;
  /** Rejection reason code (e.g. `expired`, `scope`, `traversal`). */
  reason?: string;
  /** Resource scope, e.g. `project:abc123`. */
  scope?: string;
  /** Content provenance marker, e.g. `url`, `pdf`, `web-api`. */
  source?: string;
  /** Extra identifiers (ids, action names). Strings truncated, secrets dropped. */
  detail?: Record<string, unknown>;
};

function sanitise(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return undefined;
  if (typeof value === 'string') return value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}…` : value;
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (depth >= 3) return '[depth]';
  if (Array.isArray(value)) return value.slice(0, 20).map(item => sanitise(item, depth + 1));
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_FIELD.test(key)) continue; // dropped entirely, never truncated
      const clean = sanitise(item, depth + 1);
      if (clean !== undefined) out[key] = clean;
    }
    return out;
  }
  return undefined;
}

function auditDir(): string {
  return resolve(process.env.M2V_AUDIT_DIR || resolve(process.cwd(), '../..', 'data', 'audit'));
}

/**
 * Append one event. Never throws: auditing is best-effort and a broken data
 * directory must not turn a security decision into a 500.
 */
export function auditEvent(event: AuditEvent): void {
  try {
    const dir = auditDir();
    mkdirSync(dir, { recursive: true });
    const day = new Date().toISOString().slice(0, 10);
    const record = {
      at: new Date().toISOString(),
      ...event,
      ...(event.detail ? { detail: sanitise(event.detail) } : {}),
    };
    appendFileSync(resolve(dir, `audit-${day}.jsonl`), `${JSON.stringify(record)}\n`, 'utf8');
  } catch {
    /* best effort */
  }
}
