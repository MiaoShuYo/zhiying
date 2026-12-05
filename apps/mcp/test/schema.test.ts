/**
 * #337-3 参数与异常：JSON Schema 校验覆盖全部工具的入参。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { validateArgs } from '../src/validate.js';
import { TOOLS } from '../src/registry.js';

test('基础类型校验给出中文可读错误', () => {
  assert.equal(validateArgs({ type: 'string' }, 'x').valid, true);
  const wrong = validateArgs({ type: 'string' }, 42);
  assert.equal(wrong.valid, false);
  assert.match(wrong.errors[0]!, /必须是字符串类型/);

  assert.equal(validateArgs({ type: 'integer' }, 3).valid, true);
  assert.equal(validateArgs({ type: 'integer' }, 3.5).valid, false, '3.5 不是整数');
  assert.equal(validateArgs({ type: 'number' }, 3).valid, true, 'number 接受整数');
  assert.equal(validateArgs({ type: 'boolean' }, false).valid, true);
  assert.equal(validateArgs({ type: 'array' }, []).valid, true);
  assert.equal(validateArgs({ type: 'object' }, {}).valid, true);
  assert.equal(validateArgs({ type: 'object' }, []).valid, false, '数组不是对象');
});

test('必填、额外参数、枚举与边界', () => {
  const schema = {
    type: 'object',
    properties: {
      id: { type: 'string', minLength: 1 },
      limit: { type: 'integer', minimum: 1, maximum: 100 },
      preset: { type: 'string', enum: ['full', 'draft'] },
      tags: { type: 'array', items: { type: 'string' }, minItems: 1 },
    },
    required: ['id'],
    additionalProperties: false,
  } as const;

  assert.equal(validateArgs(schema, { id: 'a' }).valid, true);
  assert.match(validateArgs(schema, {}).errors[0]!, /缺少必填参数 id/);
  assert.match(validateArgs(schema, { id: '' }).errors[0]!, /至少需要 1 个字符/);
  assert.match(validateArgs(schema, { id: 'a', limit: 0 }).errors[0]!, /不能小于 1/);
  assert.match(validateArgs(schema, { id: 'a', limit: 101 }).errors[0]!, /不能大于 100/);
  assert.match(validateArgs(schema, { id: 'a', preset: 'medium' }).errors[0]!, /只允许：full、draft/);
  assert.match(validateArgs(schema, { id: 'a', bogus: 1 }).errors[0]!, /不支持的参数 bogus/);
  assert.match(validateArgs(schema, { id: 'a', tags: [] }).errors[0]!, /至少需要 1 项/);
  assert.match(validateArgs(schema, { id: 'a', tags: [1] }).errors[0]!, /tags\[0\]必须是字符串类型/);
});

test('一次返回全部错误，方便客户端一次改对', () => {
  const result = validateArgs(
    { type: 'object', properties: { a: { type: 'string' }, b: { type: 'integer' } }, required: ['a', 'b'], additionalProperties: false },
    { b: 'nope', extra: true },
  );
  assert.equal(result.valid, false);
  assert.equal(result.errors.length, 3, `应报 3 个错误，实际：${result.errors.join(' | ')}`);
  assert.ok(result.errors.some(item => item.includes('缺少必填参数 a')));
  assert.ok(result.errors.some(item => item.includes('b')));
  assert.ok(result.errors.some(item => item.includes('extra')));
});

test('每个工具的 inputSchema 都是合法的对象 schema', () => {
  const names = new Set<string>();
  for (const tool of TOOLS) {
    assert.ok(!names.has(tool.name), `工具名重复：${tool.name}`);
    names.add(tool.name);

    const schema = tool.inputSchema as Record<string, unknown>;
    assert.equal(schema.type, 'object', `${tool.name} 的 inputSchema 必须是 object`);
    assert.equal(schema.additionalProperties, false, `${tool.name} 必须禁止未知参数`);
    assert.ok(schema.description || tool.description, `${tool.name} 缺少描述`);

    const properties = (schema.properties ?? {}) as Record<string, unknown>;
    const required = (schema.required as string[] | undefined) ?? [];
    for (const key of required) {
      assert.ok(key in properties, `${tool.name} 的必填参数 ${key} 没有定义`);
    }
    assert.ok(!required.includes('confirm'), `${tool.name} 不应把 confirm 设为必填`);

    // 未知参数一律被拒（additionalProperties:false），因此每个工具都会拒绝。
    const unknown = validateArgs(tool.inputSchema, { __probe__: 'x' });
    assert.equal(unknown.valid, false, `${tool.name} 应拒绝未知参数`);
    assert.ok(
      unknown.errors.some(item => item.includes('不支持的参数 __probe__')),
      `${tool.name} 未报告未知参数，实际：${unknown.errors.join(' | ')}`,
    );
  }
  assert.ok(names.size >= 70, `工具数量偏少：${names.size}`);
});

test('破坏性工具的 schema 都声明了可选的 confirm', () => {
  for (const tool of TOOLS) {
    if (!tool.sensitive) continue;
    const properties = ((tool.inputSchema as Record<string, unknown>).properties ?? {}) as Record<string, unknown>;
    assert.ok('confirm' in properties, `${tool.name} 是破坏性工具但 schema 里没有 confirm`);
    const required = ((tool.inputSchema as Record<string, unknown>).required as string[] | undefined) ?? [];
    assert.ok(!required.includes('confirm'), `${tool.name} 不应把 confirm 设为必填（否则永远无法触发预览）`);
    assert.ok(tool.preview, `${tool.name} 是破坏性工具但没有影响面预览`);
  }
});

test('每个工具都有且只有一条执行路径（execute 或 build）', () => {
  for (const tool of TOOLS) {
    const paths = [Boolean(tool.execute), Boolean(tool.build)].filter(Boolean).length;
    assert.equal(paths, 1, `${tool.name} 必须且只能定义 execute/build 之一，当前 ${paths} 个`);
  }
  // #338 编排工具是组合型，走 execute。
  for (const name of ['zhiying_auto_plan', 'zhiying_auto_start', 'zhiying_auto_status']) {
    const tool = TOOLS.find(entry => entry.name === name);
    assert.ok(tool, `缺少工具 ${name}`);
    assert.ok(tool!.execute, `${name} 应使用 execute`);
  }
});
