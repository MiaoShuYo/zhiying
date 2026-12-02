/**
 * Cross-directory read guard (#368).
 *
 * Several flows resolve a stored relative path (`sourcePath`, snapshot files)
 * against a root before reading it. The values are written by our own upload
 * and restore code today, but the execution layer must not rely on that: a
 * poisoned value must fail closed, with an audit record, instead of silently
 * reading `../../.env` into the source text that later goes to the model.
 */

import { relative, resolve, isAbsolute, sep } from 'node:path';
import { auditEvent } from './audit';

export class PathEscapeError extends Error {
  readonly code = 'path_outside_root';
  constructor(readonly candidate: string, readonly root: string) {
    super(`路径越界：${candidate} 不在允许的目录 ${root} 内`);
    this.name = 'PathEscapeError';
  }
}

/**
 * Resolve `candidate` against `root` and require the result to stay inside it
 * (symlink-free containment check on the resolved path; `..` segments and
 * absolute paths that climb out are rejected). On rejection an audit event is
 * written and `PathEscapeError` is thrown.
 */
export function resolveInsideRoot(root: string, candidate: string, operation: string): string {
  const resolvedRoot = resolve(root);
  const resolved = resolve(resolvedRoot, candidate);
  const rel = relative(resolvedRoot, resolved);
  const escapes = rel === '' ? false : rel.startsWith('..') || isAbsolute(rel);
  if (escapes) {
    auditEvent({
      operation,
      decision: 'path_rejected',
      reason: 'outside_root',
      source: 'path-guard',
      detail: { root: resolvedRoot, candidate: candidate.slice(0, 300) },
    });
    throw new PathEscapeError(candidate, resolvedRoot);
  }
  return resolved;
}

/** Convenience for `a/b/c` style checks after a path was already built. */
export function isInsideRoot(root: string, candidate: string): boolean {
  const rel = relative(resolve(root), resolve(candidate));
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}
