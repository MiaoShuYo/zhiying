import { ManifestStoreError } from './manifest-store';

/**
 * #373 路由层错误映射：ManifestStoreError → { error, code } + 对应状态码；
 * 其余错误回退 500（不外带堆栈）。四个 manifests 路由共用。
 */
export function manifestErrorResponse(error: unknown, fallback: string): Response {
  if (error instanceof ManifestStoreError) {
    return Response.json({ error: error.message, code: error.code }, { status: error.status });
  }
  console.error(`[manifest-api] ${fallback}：`, error instanceof Error ? error.message : error);
  return Response.json({ error: fallback, code: 'internal_error' }, { status: 500 });
}
