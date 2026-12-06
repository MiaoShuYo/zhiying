/**
 * Regenerates apps/mcp/contract-baseline.json — the machine-checkable snapshot of
 * the tool contract (#455).
 *
 * Run with: pnpm --filter @m2v/mcp contract:baseline
 *
 * The test suite compares the live registry against the committed baseline and
 * fails on any change that a client could notice (see test/contract.test.ts), so
 * this script is only ever run deliberately, alongside a CONTRACT_VERSION bump and
 * a CHANGELOG entry.
 */

import { writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { CONTRACT_VERSION, TOOLS, type ToolDef } from '../src/registry.js';
import { capabilityOf } from '../src/permissions.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = resolve(HERE, '..', 'contract-baseline.json');

type PropertySnapshot = Record<string, { type?: string; enum?: unknown[]; required: boolean }>;

function schemaOf(tool: ToolDef): { properties: PropertySnapshot; required: string[] } {
  const schema = tool.inputSchema as Record<string, unknown>;
  const properties = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
  const required = new Set((schema.required as string[] | undefined) ?? []);
  const snapshot: PropertySnapshot = {};
  for (const [name, definition] of Object.entries(properties)) {
    snapshot[name] = {
      ...(typeof definition.type === 'string' ? { type: definition.type } : {}),
      ...(Array.isArray(definition.enum) ? { enum: definition.enum } : {}),
      required: required.has(name),
    };
  }
  return { properties: snapshot, required: [...required].sort() };
}

function build() {
  const tools = TOOLS.map(tool => ({
    name: tool.name,
    route: tool.route,
    capability: capabilityOf(tool),
    sensitive: Boolean(tool.sensitive),
    ...schemaOf(tool),
  }));
  tools.sort((a, b) => a.name.localeCompare(b.name));

  return {
    schema: 'zhiying.mcp.contract/1',
    contractVersion: CONTRACT_VERSION,
    generatedBy: 'apps/mcp/scripts/generate-contract-baseline.ts',
    note: '破坏性变更必须先升 CONTRACT_VERSION 并在 CHANGELOG.md 写迁移说明，再重新生成本文件。',
    tools,
  };
}

const baseline = build();
writeFileSync(OUT, `${JSON.stringify(baseline, null, 2)}\n`, 'utf8');
process.stdout.write(`契约基线已写入 ${OUT}（${baseline.tools.length} 个工具，contractVersion ${baseline.contractVersion}）\n`);
