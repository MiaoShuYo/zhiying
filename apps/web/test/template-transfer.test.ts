/**
 * V1.9.4 #344 制作方案页面三操作（导出/导入/复制）：纯函数 + 源码契约。
 * 导入导出语义（信封/敏感剔除/版本拒/重名副本）由 Johnson 的
 * production-template-workflow.test.ts 覆盖，这里锁 UI 接线不漂移。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describeImportResult, exportFileName } from '../src/components/production-templates';

const read = (relative: string) => readFileSync(resolve(process.cwd(), 'apps/web/src', relative), 'utf8');

test('#344 导出文件名：优先服务端附件名，缺失时按日期兜底', () => {
  assert.equal(exportFileName('attachment; filename="m2v-templates-2026-12-05.json"', '2026-12-06'), 'm2v-templates-2026-12-05.json', '服务端文件名优先');
  assert.equal(exportFileName(null, '2026-12-05'), 'm2v-templates-2026-12-05.json');
  assert.equal(exportFileName(undefined, '2026-12-05'), 'm2v-templates-2026-12-05.json');
  assert.equal(exportFileName('attachment; filename=plain.json', '2026-12-05'), 'm2v-templates-2026-12-05.json', '无引号格式不误取');
});

test('#344 导入结果文案：导入数与逐条跳过原因都要可见', () => {
  assert.equal(describeImportResult({ imported: [{}, {}], skipped: [] }), '已导入 2 份制作方案');
  assert.equal(
    describeImportResult({ imported: [{}], skipped: [{ name: '方案A', reason: '与现有方案重名' }, { name: '方案B', reason: '版本过新' }] }),
    '已导入 1 份制作方案；跳过 2 份：方案A（与现有方案重名）、方案B（版本过新）',
    '跳过明细逐条列出，QA 才能核对部分成功语义',
  );
  assert.equal(describeImportResult({}), '已导入 0 份制作方案', '空响应不崩');
  assert.equal(describeImportResult({ skipped: [{ name: 42, reason: null }] }), '已导入 0 份制作方案；跳过 1 份：未知方案（未知原因）', '坏数据降级不崩');
});

test('#344 源码契约：导出/导入/复制三操作接线与防线', () => {
  const source = read('components/production-templates.tsx');

  // 三操作入口齐全：导出、导入（隐藏文件选择器）、复制（既有 PATCH duplicate）。
  assert.match(source, /导出方案/, '导出按钮');
  assert.match(source, /导入方案/, '导入按钮');
  assert.match(source, /importInputRef\.current\?\.click\(\)/, '导入走文件选择器');
  assert.match(source, /accept="\.json,application\/json"/, '只收 JSON');
  assert.match(source, /onClick=\{\(\) => void templateAction\(template, 'duplicate'\)\}/, '复制按钮走既有 duplicate 动作');

  // 端点按 Johnson 定稿：GET export、POST import。
  assert.match(source, /fetch\('\/api\/settings\/production-templates\/export'/, '导出端点');
  assert.match(source, /fetch\('\/api\/settings\/production-templates\/import'/, '导入端点');

  // 敏感字段提示：导出成功后明示已剔除；静态提示说明副本/版本语义。
  assert.match(source, /已在服务端剔除 API Key 等敏感字段/, '导出成功提示含脱敏说明');
  assert.match(source, /导出文件已在服务端剔除 API Key 等敏感字段/, '静态提示含脱敏说明');
  assert.match(source, /自动加「副本」/, '静态提示说明重名语义');

  // 防线：进行中禁用；本地 JSON 预检；服务端错误原样展示（json() 抛 error）。
  assert.match(source, /if \(busy \|\| working\) return;/, '两个操作都有防重复入口');
  assert.match(source, /所选文件不是有效的 JSON/, '本地 JSON 预检');
  assert.match(source, /disabled=\{busy \|\| working\} onClick=\{\(\) => void exportTemplates\(\)\}/, '导出按钮忙态禁用');
  assert.match(source, /disabled=\{busy \|\| working\} onClick=\{\(\) => importInputRef/, '导入按钮忙态禁用');

  // 导入成功后必须刷新列表（新方案立即可见）。
  const importBody = source.slice(source.indexOf('async function importTemplates'));
  assert.match(importBody, /await reload\(\)/, '导入成功刷新列表');
});
