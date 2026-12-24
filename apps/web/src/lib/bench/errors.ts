/**
 * #372 基准库结构化错误：Web API / CLI / MCP 共用同一套 code，路由按 status 落 HTTP 状态码。
 * 响应体固定为 `{ error, code, details? }`，不泄漏堆栈。
 */
export type BenchErrorCode =
  | 'invalid_request'
  | 'invalid_config'
  | 'invalid_dataset'
  | 'dataset_not_found'
  | 'invalid_run_id'
  | 'run_not_found'
  | 'run_exists'
  | 'run_not_active'
  | 'run_not_resumable'
  | 'run_not_ready'
  | 'run_corrupt'
  | 'report_not_ready'
  | 'invalid_format'
  | 'invalid_rating'
  | 'rating_duplicate'
  | 'invalid_gate'
  | 'gate_not_found'
  | 'invalid_compare'
  | 'invalid_input'
  | 'dataset_mismatch'
  | 'invalid_base_url'
  | 'invalid_repeats'
  | 'storage_error'
  | 'internal_error';

export class BenchError extends Error {
  readonly status: number;
  readonly code: BenchErrorCode;
  readonly details?: unknown;

  constructor(status: number, code: BenchErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = 'BenchError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function isBenchError(error: unknown): error is BenchError {
  return error instanceof BenchError;
}

/** 把任意异常转成 `{status, body}`；BenchError 原样映射，其余按内部错误隐藏细节。 */
export function benchErrorResponse(error: unknown): { status: number; body: { error: string; code: string; details?: unknown } } {
  if (isBenchError(error)) {
    return {
      status: error.status,
      body: { error: error.message, code: error.code, ...(error.details !== undefined ? { details: error.details } : {}) },
    };
  }
  return { status: 500, body: { error: '基准服务内部错误', code: 'internal_error' } };
}
