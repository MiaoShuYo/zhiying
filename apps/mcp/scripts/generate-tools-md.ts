/**
 * Regenerates the mapping table inside apps/mcp/TOOLS.md from the tool registry.
 *
 * Run with: pnpm --filter @m2v/mcp tools:md
 *
 * The prose outside the markers is hand-written; everything between them is
 * derived from TOOLS, so the document cannot drift away from the code. The test
 * suite additionally checks that every real API route appears in the output.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

import { CONTRACT_VERSION, TOOLS, type JsonSchema } from '../src/registry.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const TARGET = resolve(HERE, '..', 'TOOLS.md');
const BEGIN = '<!-- BEGIN GENERATED TABLE -->';
const END = '<!-- END GENERATED TABLE -->';
const VERSION_BEGIN = '<!-- BEGIN CONTRACT VERSION -->';
const VERSION_END = '<!-- END CONTRACT VERSION -->';

function parameters(tool: (typeof TOOLS)[number]): string {
  const properties = ((tool.inputSchema as Record<string, unknown>).properties ?? {}) as Record<string, JsonSchema>;
  const keys = Object.keys(properties);
  if (!keys.length) return '（无）';
  return keys.map(key => `\`${key}\``).join(' ');
}

function sensitivity(tool: (typeof TOOLS)[number]): string {
  if (tool.operatorOnly) return '**是**';
  if (!tool.sensitive) return '否';
  return typeof tool.sensitive === 'function' ? '**条件**' : '**是**';
}

function routeCell(tool: (typeof TOOLS)[number]): string {
  const marker = tool.returnsUrl !== undefined ? '（URL，不拉流）' : tool.attachUrl ? '（JSON + URL）' : '';
  return `\`${tool.route}\`${marker}`;
}

function render(): string {
  const lines: string[] = [];
  const pages = [...new Set(TOOLS.map(tool => tool.page))];

  lines.push(`共 **${TOOLS.length}** 个工具，覆盖 **${new Set(TOOLS.map(tool => tool.route.split(' ')[0] + ' ' + toolPath(tool.route))).size}** 条 API 路由。`);
  lines.push('');
  lines.push('| 页面 / 功能 | API 路由 | MCP 工具 | 参数 | 敏感 |');
  lines.push('| --- | --- | --- | --- | --- |');

  for (const page of pages) {
    for (const tool of TOOLS.filter(entry => entry.page === page)) {
      const cells = [page, routeCell(tool), `\`${tool.name}\``, parameters(tool), sensitivity(tool)];
      lines.push(`| ${cells.join(' | ')} |`);
    }
  }

  lines.push('');
  lines.push(`> 敏感列含义：**是** = 破坏性操作，需两步确认（先取 \`confirmationToken\` 再回传，见 §4）；**条件** = 仅在特定参数下需要确认（见工具描述）；否 = 普通操作。`);
  lines.push(`> 路由列标注 **URL，不拉流** 的工具只返回下载地址、不请求资源体；**JSON + URL** 表示先走 JSON 探测（保留 404/409/过期语义）再附上下载地址。`);
  lines.push(`> 上表由 \`pnpm --filter @m2v/mcp tools:md\` 从 \`src/registry.ts\` 生成，请勿手工编辑表格内容。`);
  return lines.join('\n');
}

function toolPath(route: string): string {
  const afterMethod = route.slice(route.indexOf(' ') + 1);
  return afterMethod.split('?')[0]!.split(' (')[0]!;
}

function main(): void {
  const doc = readFileSync(TARGET, 'utf8');
  const start = doc.indexOf(BEGIN);
  const end = doc.indexOf(END);
  if (start === -1 || end === -1 || end < start) {
    throw new Error(`TOOLS.md 缺少生成标记 ${BEGIN} / ${END}`);
  }
  // Table first (indices are computed against the original text), then the version
  // header, whose own markers are looked up afterwards so a longer version string
  // cannot shift anything.
  let next = `${doc.slice(0, start + BEGIN.length)}\n${render()}\n${doc.slice(end)}`;

  const versionStart = next.indexOf(VERSION_BEGIN);
  const versionEnd = next.indexOf(VERSION_END);
  if (versionStart === -1 || versionEnd === -1 || versionEnd < versionStart) {
    throw new Error(`TOOLS.md 缺少版本标记 ${VERSION_BEGIN} / ${VERSION_END}`);
  }
  next = `${next.slice(0, versionStart + VERSION_BEGIN.length)}${CONTRACT_VERSION}${next.slice(versionEnd)}`;

  writeFileSync(TARGET, next, 'utf8');
  process.stdout.write(`已更新 ${TARGET}（${TOOLS.length} 个工具，契约版本 ${CONTRACT_VERSION}）\n`);
}

main();
