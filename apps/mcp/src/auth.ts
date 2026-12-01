/**
 * Startup and per-request token validation (#337 §2.2).
 *
 * The token lives only in this process: it is read from `ZHIYING_MCP_TOKEN` at
 * startup and never forwarded to the web API (which is unauthenticated by design)
 * and never written into a response. Each tool call re-checks it in constant time,
 * so a token that has been cleared or swapped since startup stops the request
 * instead of silently widening access.
 *
 * Rotation = change the env var and restart the server.
 */

import { createHash, timingSafeEqual } from 'node:crypto';

function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

/**
 * Build a constant-time comparator bound to the token observed at startup.
 *
 * Hashing first keeps the comparison fixed-width, so `timingSafeEqual` stays
 * constant-time even if the candidate has a different length.
 */
export function createTokenGuard(expectedToken: string): (candidate: string) => boolean {
  const expected = digest(expectedToken);
  return (candidate: string): boolean => {
    const actual = digest(candidate);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  };
}

export const TOKEN_INVALID_MESSAGE = '访问令牌无效：当前请求使用的 ZHIYING_MCP_TOKEN 与启动时的不一致。令牌轮换需要修改环境变量并重启 MCP 服务器。';
