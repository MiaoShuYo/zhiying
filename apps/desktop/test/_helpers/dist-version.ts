/**
 * dist 产物版本动态读取（#423 配套：测试不钉死版本号）。
 *
 * 版本锚点 = `dist/release-info.json` 的 `version`（构建时写入）。测试改为断言「各自独立写入
 * 的产物彼此一致」——Setup.exe PE 版本、版本化目录名、install.json/DisplayVersion、GUI 标题、
 * release-manifest/components——而不是与某个写死的版本串比较；每次重建产物测试自动适配。
 * release-info 缺失时返回空值，调用方沿用「未构建 → skip」的既有语义。
 */
import fs from 'node:fs';
import path from 'node:path';
import { REPO_ROOT } from './temp';

export const DIST = path.join(REPO_ROOT, 'dist');

export interface DistReleaseInfo {
  version?: string;
  profile?: string;
  installer?: string;
  innoVersion?: string;
  setup?: { sha256?: string; sizeBytes?: number };
}

export function readDistReleaseInfo(): DistReleaseInfo | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(DIST, 'release-info.json'), 'utf8')) as DistReleaseInfo;
  } catch {
    return null;
  }
}

/** 版本锚点：release-info.version；缺失或非法返回 null（调用方按“未构建”跳过）。 */
export function distVersion(): string | null {
  const version = readDistReleaseInfo()?.version;
  return typeof version === 'string' && version.trim() ? version.trim() : null;
}

/** 版本化运行目录 `dist/desktop/Zhiying-<version>-lite`；版本未知时扫描回落，找不到保持不存在路径（沿用 skip 语义）。 */
export function distProductDir(): string {
  const version = distVersion();
  if (version) return path.join(DIST, 'desktop', `Zhiying-${version}-lite`);
  try {
    const hit = fs.readdirSync(path.join(DIST, 'desktop')).find(name => /^Zhiying-.+-lite$/.test(name));
    if (hit) return path.join(DIST, 'desktop', hit);
  } catch { /* dist 未构建 */ }
  return path.join(DIST, 'desktop', 'Zhiying-unbuilt-lite');
}

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function requireVersion(version: string | null): string {
  if (!version) {
    throw new Error('dist 版本未知（dist/release-info.json 缺失或无 version 字段），请先构建：pnpm build:desktop && pnpm build:installer');
  }
  return version;
}

/** `^1\.9\.3(\.\d+)?$` —— Setup.exe FileVersion/ProductVersion 断言。 */
export function productVersionPattern(version: string | null = distVersion()): RegExp {
  return new RegExp(`^${escapeRegExp(requireVersion(version))}(\\.\\d+)?$`);
}

/** `^1\.9\.3\.0$` —— 启动器四段 assembly 版本（build-desktop assemblyVersion 规则：不足 4 段补 0）。 */
export function assemblyVersionPattern(version: string | null = distVersion()): RegExp {
  return new RegExp(`^${escapeRegExp(requireVersion(version))}\\.0$`);
}
