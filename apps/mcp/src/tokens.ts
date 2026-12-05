#!/usr/bin/env node
/**
 * Token administration for the MCP permission tiers (#455).
 *
 *   pnpm --filter @m2v/mcp tokens -- issue --name qa --tier readonly --client karenwell
 *   pnpm --filter @m2v/mcp tokens -- issue --name ci --tier readwrite --client ci --project cmx123 --ttl 30d
 *   pnpm --filter @m2v/mcp tokens -- list
 *   pnpm --filter @m2v/mcp tokens -- revoke <id>
 *
 * The raw token is printed exactly once and never written to disk — only its
 * SHA-256 goes into the registry, so a leaked settings file cannot leak a usable
 * credential. Nothing here logs a token value.
 */

import { TokenRegistry, DEFAULT_TOKEN_FILE } from './token-registry.js';
import { PERMISSION_TIERS, type PermissionTier } from './permissions.js';

type Args = { _: string[]; [key: string]: string | string[] | boolean };

function parseArgs(argv: string[]): Args {
  const out: Args = { _: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index]!;
    if (!item.startsWith('--')) {
      out._.push(item);
      continue;
    }
    const key = item.slice(2);
    const next = argv[index + 1];
    if (next && !next.startsWith('--')) {
      out[key] = out[key] === undefined ? next : [...(Array.isArray(out[key]) ? out[key] as string[] : [out[key] as string]), next];
      index += 1;
    } else {
      out[key] = true;
    }
  }
  return out;
}

/** `30d` / `12h` / `90m` → milliseconds. */
function parseTtl(value: string): number {
  const match = /^(\d+)([smhd])$/.exec(value.trim());
  if (!match) throw new Error(`--ttl 格式应为 <数字><s|m|h|d>，例如 30d，收到「${value}」`);
  const amount = Number(match[1]);
  const unit = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }[match[2] as 's' | 'm' | 'h' | 'd']!;
  return amount * unit;
}

function usage(): number {
  process.stderr.write(
    [
      '用法：',
      '  pnpm --filter @m2v/mcp tokens -- issue --name <名称> --tier <readonly|export|readwrite|destructive> --client <客户端标识> [--project <id>]... [--ttl 30d]',
      '  pnpm --filter @m2v/mcp tokens -- list',
      '  pnpm --filter @m2v/mcp tokens -- revoke <token-id>',
      '',
      `注册表：${DEFAULT_TOKEN_FILE}`,
      '',
    ].join('\n'),
  );
  return 2;
}

function main(): number {
  // `pnpm --filter @m2v/mcp tokens -- issue …` passes a literal `--` through;
  // drop it (and any stray leading separator) so the subcommand is argv[0].
  const argv = process.argv.slice(2).filter((value, index) => !(value === '--' && index === 0));
  const command = argv[0];
  const flags = parseArgs(argv.slice(1));
  const registry = new TokenRegistry();

  if (command === 'issue') {
    const name = typeof flags.name === 'string' ? flags.name.trim() : '';
    const tier = typeof flags.tier === 'string' ? flags.tier.trim() : '';
    const clientId = typeof flags.client === 'string' ? flags.client.trim() : '';
    if (!name || !clientId) {
      process.stderr.write('issue 需要 --name 与 --client\n');
      return usage();
    }
    if (!(PERMISSION_TIERS as readonly string[]).includes(tier)) {
      process.stderr.write(`--tier 只能是 ${PERMISSION_TIERS.join(' / ')}，收到「${tier}」\n`);
      return usage();
    }
    const projects = flags.project === undefined ? null : (Array.isArray(flags.project) ? flags.project : [flags.project as string]);
    const ttl = typeof flags.ttl === 'string' ? parseTtl(flags.ttl) : undefined;

    const { record, token } = registry.issue({ name, tier: tier as PermissionTier, clientId, projects, ttlMs: ttl });

    // Printed once, to stdout only: this is the only moment the raw value exists.
    process.stdout.write(`${JSON.stringify({
      id: record.id,
      name: record.name,
      tier: record.tier,
      clientId: record.clientId,
      projects: record.projects ?? null,
      expiresAt: record.expiresAt,
      token,
    }, null, 2)}\n`);
    process.stderr.write('↑ 令牌仅显示这一次，未写入磁盘；请立刻保存到客户端配置。\n');
    return 0;
  }

  if (command === 'list') {
    const records = registry.list();
    if (!records.length) {
      process.stdout.write(`注册表为空（${DEFAULT_TOKEN_FILE}）。\n没有注册表文件时，启动令牌按 readwrite 兜底，保持 V1.9.3 行为。\n`);
      return 0;
    }
    for (const record of records) {
      const state = record.revokedAt ? '已撤销' : record.expiresAt && Date.parse(record.expiresAt) <= Date.now() ? '已过期' : '有效';
      process.stdout.write(
        `${record.id}  ${record.name}  tier=${record.tier}  client=${record.clientId}  ` +
        `${record.projects ? `projects=${record.projects.join(',')}` : 'projects=*'}  ${state}\n`,
      );
    }
    return 0;
  }

  if (command === 'revoke') {
    const id = flags._[0];
    if (!id) {
      process.stderr.write('revoke 需要令牌 id（用 list 查看）\n');
      return usage();
    }
    const changed = registry.revoke(id);
    process.stdout.write(changed ? `已撤销 ${id}，下一次调用即生效。\n` : `未找到未撤销的令牌 ${id}\n`);
    return changed ? 0 : 1;
  }

  return usage();
}

try {
  process.exitCode = main();
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
