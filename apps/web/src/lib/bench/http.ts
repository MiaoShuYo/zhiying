/** #372 Web API 路由公共 HTTP 助手：JSON 解析与结构化错误响应。 */
import { BenchError, benchErrorResponse } from './errors';

export function benchErrorJson(error: unknown): Response {
  const { status, body } = benchErrorResponse(error);
  return Response.json(body, { status });
}

export async function readJsonBody(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    throw new BenchError(400, 'invalid_request', '请求体必须是合法 JSON');
  }
}
