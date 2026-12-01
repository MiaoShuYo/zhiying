/**
 * Minimal JSON Schema validator for tool arguments (#337 §4.3 参数与异常).
 *
 * The MCP SDK validates tool input only when given a zod schema, and zod is not an
 * allowed dependency for this package — so the server validates the subset of JSON
 * Schema its own registry actually uses: type, required, properties,
 * additionalProperties, enum, items, numeric/string bounds and pattern.
 *
 * Every message is Chinese and names the offending argument, so a client can act
 * on it without seeing internals.
 */

import type { JsonSchema } from './registry.js';

export type ValidationResult = { valid: boolean; errors: string[] };

const TYPE_LABELS: Record<string, string> = {
  string: '字符串',
  number: '数值',
  integer: '整数',
  boolean: '布尔值',
  array: '数组',
  object: '对象',
  null: 'null',
};

function typeOf(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  const kind = typeof value;
  if (kind === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  return kind;
}

/** `integer` accepts any `number` whose value is integral; `number` accepts integers too. */
function matchesType(expected: string, actual: string, value: unknown): boolean {
  if (expected === 'number') return actual === 'number' || actual === 'integer';
  if (expected === 'integer') return actual === 'integer' || (actual === 'number' && Number.isInteger(value));
  return expected === actual;
}

/**
 * Validate `value` against `schema`, returning every problem found (not just the
 * first) so a client can fix its call in one round trip.
 */
export function validateArgs(schema: JsonSchema, value: unknown, path = '参数'): ValidationResult {
  const errors: string[] = [];
  check(schema, value, path, errors);
  return { valid: errors.length === 0, errors };
}

function check(schema: JsonSchema, value: unknown, path: string, errors: string[]): void {
  const expected = schema.type;
  if (expected) {
    const actual = typeOf(value);
    if (!matchesType(expected, actual, value)) {
      errors.push(`${path}必须是${TYPE_LABELS[expected] ?? expected}类型，当前是${TYPE_LABELS[actual] ?? actual}`);
      return; // Further keyword checks would only produce noise.
    }
  }

  if (Array.isArray(schema.enum) && !schema.enum.some(option => option === value)) {
    errors.push(`${path}取值无效，只允许：${schema.enum.map(option => String(option)).join('、')}`);
  }

  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
      errors.push(`${path}至少需要 ${schema.minLength} 个字符`);
    }
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
      errors.push(`${path}最多 ${schema.maxLength} 个字符`);
    }
    if (typeof schema.pattern === 'string' && !new RegExp(schema.pattern).test(value)) {
      errors.push(`${path}格式不符合要求`);
    }
  }

  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      errors.push(`${path}不能小于 ${schema.minimum}`);
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      errors.push(`${path}不能大于 ${schema.maximum}`);
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
      errors.push(`${path}至少需要 ${schema.minItems} 项`);
    }
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
      errors.push(`${path}最多 ${schema.maxItems} 项`);
    }
    if (schema.items && typeof schema.items === 'object') {
      value.forEach((item, index) => check(schema.items as JsonSchema, item, `${path}[${index}]`, errors));
    }
  }

  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    const properties = (schema.properties ?? {}) as Record<string, JsonSchema>;

    for (const key of (schema.required as string[] | undefined) ?? []) {
      if (!(key in record) || record[key] === undefined || record[key] === null) {
        errors.push(`缺少必填参数 ${key}`);
      }
    }

    if (schema.additionalProperties === false) {
      for (const key of Object.keys(record)) {
        if (!(key in properties)) errors.push(`不支持的参数 ${key}`);
      }
    }

    for (const [key, child] of Object.entries(properties)) {
      if (key in record && record[key] !== undefined && record[key] !== null) {
        check(child, record[key], key, errors);
      }
    }
  }
}
