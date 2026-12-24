/**
 * #373 生成过程可复现记录（manifest）——JSON 文件店。
 *
 * Chief 口径（台账 36a9af9）：原子写、损坏留证、ID 唯一、列表分页/上限、导出脱敏
 * （不含密钥、不含完整敏感提示词）。
 *
 * 设计要点：
 * - 目录 `data/manifests/`（`M2V_DATA_DIR` 可覆盖——测试隔离用；缺省与 batch-queue 同款
 *   `resolve(cwd, '../..', 'data', …)`，Next 运行时 cwd=apps/web → 仓库根）；
 * - **十项字段缺失一律显式 `'unknown'`**，绝不编造确定值（issue 红线）；
 * - 写入即按键名脱敏（SECRET_FIELD 与 #368/#345 审计同一份正则），导出再加字符串截断
 *   （不外带完整敏感提示词）——双层防御；
 * - 损坏文件改名 `.corrupt-<ts>` 留证后跳过/报错，绝不静默覆盖（review-store 同款）。
 */

import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { dirname, basename, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { SECRET_FIELD } from './audit.js';

/** 十项字段之一缺失时的显式占位——QA 可直接 grep 断言。 */
export const MANIFEST_UNKNOWN = 'unknown';

export const MANIFEST_FORMAT = 'm2v.manifest';
export const MANIFEST_FORMAT_VERSION = 1;

/** 列表分页上限（Chief：列表必须有上限）。 */
export const MANIFEST_MAX_PAGE_SIZE = 100;
export const MANIFEST_DEFAULT_PAGE_SIZE = 20;

/** 导出截断阈值：完整提示词不外带（audit 日志口径 300，导出同值）。 */
export const MANIFEST_EXPORT_MAX_STRING = 300;

export type ManifestArtifact = {
  kind: string;
  path: string;
  /** 产物指纹（sha256:… 或 unknown）。 */
  fingerprint: string;
};

export type Manifest = {
  id: string;
  projectId: string;
  stage: string;
  createdAt: string;
  /** 来源指纹（正文/素材的输入指纹）。 */
  sourceFingerprint: string;
  projectRevision: number | typeof MANIFEST_UNKNOWN;
  modelProvider: string;
  modelVersion: string;
  promptTemplateVersion: string;
  /** 生成参数；写入时按键名脱敏。 */
  params: Record<string, unknown> | typeof MANIFEST_UNKNOWN;
  /** 随机种子（引擎支持时记录，否则 unknown）。 */
  randomSeed: number | typeof MANIFEST_UNKNOWN;
  /** 工具调用摘要；#347 挂账接入前显式 unknown，可后补不阻塞。 */
  toolCallSummary: string;
  artifact: ManifestArtifact;
  softwareVersion: string;
  dependencyConfig: Record<string, string> | typeof MANIFEST_UNKNOWN;
};

/** recordManifest 的入参：除 projectId/stage 外全部可缺省（缺省→unknown）。 */
export type ManifestInput = {
  /** 可显式指定 id（测试/迁移用）；重复 id 报 duplicate_id，缺省自动生成 UUID。 */
  id?: string;
  projectId: string;
  stage: string;
  createdAt?: string;
  sourceFingerprint?: string;
  projectRevision?: number;
  modelProvider?: string;
  modelVersion?: string;
  promptTemplateVersion?: string;
  params?: Record<string, unknown>;
  randomSeed?: number;
  toolCallSummary?: string;
  artifact?: Partial<ManifestArtifact>;
  softwareVersion?: string;
  dependencyConfig?: Record<string, string>;
};

export type ManifestSummary = Omit<Manifest, 'params' | 'dependencyConfig'>;

export type ManifestListPage = {
  items: ManifestSummary[];
  page: number;
  pageSize: number;
  total: number;
};

export type ManifestDiffItem = {
  field: string;
  recorded: string;
  current: string;
  changed: boolean;
};

export type ManifestDiff = {
  items: ManifestDiffItem[];
  changed: boolean;
};

/** 路由层可直接映射 HTTP 状态；code 供 MCP/测试断言。 */
export class ManifestStoreError extends Error {
  constructor(message: string, readonly status = 400, readonly code = 'invalid_input') {
    super(message);
  }
}

/** ID 即文件名：公共入口统一过闸，拒绝路径穿越（`../`、分隔符），#368 注入口径。 */
const SAFE_MANIFEST_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function assertSafeManifestId(id: string): void {
  if (!SAFE_MANIFEST_ID.test(id) || id.includes('..')) {
    throw new ManifestStoreError(`manifest id 非法：${id}`, 400, 'invalid_id');
  }
}

export function manifestsDir(): string {
  const root = process.env.M2V_DATA_DIR ? resolve(process.env.M2V_DATA_DIR) : resolve(process.cwd(), '../..', 'data');
  return resolve(root, 'manifests');
}

const manifestFile = (id: string) => resolve(manifestsDir(), `${id}.json`);

/** 按键名递归脱敏：命中的键整值替换，字符串超阈值截断（导出层用）。 */
export function redactManifestValue(value: unknown, truncate: boolean): unknown {
  if (Array.isArray(value)) return value.map(item => redactManifestValue(item, truncate));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = SECRET_FIELD.test(key) ? '[已脱敏]' : redactManifestValue(item, truncate);
    }
    return out;
  }
  if (truncate && typeof value === 'string' && value.length > MANIFEST_EXPORT_MAX_STRING) {
    return `${value.slice(0, MANIFEST_EXPORT_MAX_STRING)}…（已截断，共 ${value.length} 字）`;
  }
  return value;
}

function unknownString(value: unknown): string {
  return typeof value === 'string' && value.trim() ? value : MANIFEST_UNKNOWN;
}

function unknownNumber(value: unknown): number | typeof MANIFEST_UNKNOWN {
  return typeof value === 'number' && Number.isFinite(value) ? value : MANIFEST_UNKNOWN;
}

/** 十项缺失显式 unknown + 写入层按键名脱敏（导出层再截断，双层防御）。 */
export function normalizeManifestInput(input: ManifestInput, id: string, createdAt: string): Manifest {
  if (!input.projectId || typeof input.projectId !== 'string') {
    throw new ManifestStoreError('manifest 缺少 projectId', 400, 'invalid_input');
  }
  if (!input.stage || typeof input.stage !== 'string') {
    throw new ManifestStoreError('manifest 缺少 stage', 400, 'invalid_input');
  }
  const params = input.params === undefined
    ? MANIFEST_UNKNOWN
    : redactManifestValue(input.params, false) as Record<string, unknown> | typeof MANIFEST_UNKNOWN;
  const dependencyConfig = input.dependencyConfig === undefined
    ? MANIFEST_UNKNOWN
    : redactManifestValue(input.dependencyConfig, false) as Record<string, string> | typeof MANIFEST_UNKNOWN;
  return {
    id,
    projectId: input.projectId,
    stage: input.stage,
    createdAt,
    sourceFingerprint: unknownString(input.sourceFingerprint),
    projectRevision: unknownNumber(input.projectRevision),
    modelProvider: unknownString(input.modelProvider),
    modelVersion: unknownString(input.modelVersion),
    promptTemplateVersion: unknownString(input.promptTemplateVersion),
    params,
    randomSeed: unknownNumber(input.randomSeed),
    toolCallSummary: unknownString(input.toolCallSummary),
    artifact: {
      kind: unknownString(input.artifact?.kind),
      path: unknownString(input.artifact?.path),
      fingerprint: unknownString(input.artifact?.fingerprint),
    },
    softwareVersion: unknownString(input.softwareVersion),
    dependencyConfig,
  };
}

/** ID 唯一：显式 id 查重，缺省用 UUID（碰撞概率可忽略，仍做存在性检查）。 */
async function ensureFreshId(id: string): Promise<string> {
  assertSafeManifestId(id);
  try {
    await readFile(manifestFile(id), 'utf8');
    throw new ManifestStoreError(`manifest id 已存在：${id}`, 409, 'duplicate_id');
  } catch (error) {
    if (error instanceof ManifestStoreError) throw error;
    return id; // ENOENT → 可用
  }
}

/** 原子写：tmp + rename，中途失败不留半截文件。 */
async function writeManifestFile(manifest: Manifest): Promise<void> {
  const target = manifestFile(manifest.id);
  await mkdir(dirname(target), { recursive: true });
  const temporary = `${target}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(manifest, null, 2), 'utf8');
  await rename(temporary, target);
}

/**
 * 读取单条：缺失 → null；损坏 → 改名留证后抛 `corrupt`（绝不静默覆盖）。
 * `quiet` 供列表使用：损坏跳过而不向调用方抛（留证仍执行）。
 */
async function readManifestFile(id: string, quiet = false): Promise<Manifest | null> {
  const path = manifestFile(id);
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch {
    return null; // ENOENT 或目录不存在 → 语义「不存在」
  }
  try {
    return JSON.parse(raw) as Manifest;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    await rename(path, `${path}.corrupt-${Date.now()}`).catch(() => {});
    console.warn(`[manifest-store] manifest 损坏已留证：${path}（${reason}）`);
    if (quiet) return null;
    throw new ManifestStoreError(`manifest ${id} 已损坏并留证（${basename(path)}），请核对后重新生成`, 500, 'corrupt');
  }
}

/** 捕获入口：缺失字段显式 unknown、写入层脱敏、原子落盘。 */
export async function recordManifest(input: ManifestInput): Promise<Manifest> {
  const id = await ensureFreshId(input.id ?? `mf-${randomUUID()}`);
  const createdAt = input.createdAt ?? new Date().toISOString();
  const manifest = normalizeManifestInput(input, id, createdAt);
  await writeManifestFile(manifest);
  return manifest;
}

/** 读取单条全量；不存在返回 null。 */
export async function readManifest(id: string): Promise<Manifest | null> {
  assertSafeManifestId(id);
  return readManifestFile(id);
}

/** 列表（分页+上限+projectId 过滤，createdAt 倒序）。 */
export async function listManifests(options: {
  projectId?: string;
  page?: number;
  pageSize?: number;
} = {}): Promise<ManifestListPage> {
  const page = options.page ?? 1;
  const pageSize = options.pageSize ?? MANIFEST_DEFAULT_PAGE_SIZE;
  if (!Number.isInteger(page) || page < 1) {
    throw new ManifestStoreError('page 必须是 ≥1 的整数', 400, 'invalid_page');
  }
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > MANIFEST_MAX_PAGE_SIZE) {
    throw new ManifestStoreError(`pageSize 必须是 1..${MANIFEST_MAX_PAGE_SIZE} 的整数`, 400, 'invalid_page');
  }

  let names: string[] = [];
  try {
    names = (await readdir(manifestsDir())).filter(name => name.endsWith('.json'));
  } catch {
    names = []; // 目录尚不存在 = 空列表
  }

  const all: Manifest[] = [];
  for (const name of names) {
    const manifest = await readManifestFile(name.slice(0, -5), true);
    if (manifest) all.push(manifest);
  }
  const filtered = options.projectId
    ? all.filter(item => item.projectId === options.projectId)
    : all;
  filtered.sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  const start = (page - 1) * pageSize;
  return {
    items: summarizeList(filtered.slice(start, start + pageSize)),
    page,
    pageSize,
    total: filtered.length,
  };
}

/** 导出信封（与 production-template 导出同构）：双层脱敏 + 字符串截断。 */
export async function exportManifest(id: string): Promise<{
  format: string;
  formatVersion: number;
  exportedAt: string;
  manifest: Manifest;
}> {
  const manifest = await readManifest(id);
  if (!manifest) throw new ManifestStoreError(`manifest 不存在：${id}`, 404, 'not_found');
  return {
    format: MANIFEST_FORMAT,
    formatVersion: MANIFEST_FORMAT_VERSION,
    exportedAt: new Date().toISOString(),
    manifest: redactManifestValue(manifest, true) as Manifest,
  };
}

/**
 * 重跑前差异（纯函数）：模型/提示词/参数/来源 四类逐项对照。
 * 任一侧为 unknown → 该项如实标 unknown、不判 changed（不编造一致）。
 */
export function diffManifest(
  manifest: Manifest,
  current: {
    modelProvider?: string;
    modelVersion?: string;
    promptTemplateVersion?: string;
    sourceFingerprint?: string;
    params?: Record<string, unknown>;
  },
): ManifestDiff {
  const fixed: { field: string; recorded: string; current: unknown }[] = [
    { field: '模型 Provider', recorded: manifest.modelProvider, current: current.modelProvider },
    { field: '模型版本', recorded: manifest.modelVersion, current: current.modelVersion },
    { field: '提示词模板版本', recorded: manifest.promptTemplateVersion, current: current.promptTemplateVersion },
    { field: '来源指纹', recorded: manifest.sourceFingerprint, current: current.sourceFingerprint },
  ];
  const items: ManifestDiffItem[] = fixed.map(({ field, recorded, current: now }) => {
    const nowText = now === undefined ? MANIFEST_UNKNOWN : String(now);
    const changed = recorded !== MANIFEST_UNKNOWN && nowText !== MANIFEST_UNKNOWN && recorded !== nowText;
    return { field, recorded, current: nowText, changed };
  });

  const recordedParams = manifest.params === MANIFEST_UNKNOWN ? null : manifest.params;
  const currentParams = current.params ?? null;
  if (recordedParams && currentParams) {
    const keys = [...new Set([...Object.keys(recordedParams), ...Object.keys(currentParams)])].sort();
    for (const key of keys) {
      const recorded = JSON.stringify(recordedParams[key] ?? null);
      const now = JSON.stringify(currentParams[key] ?? null);
      items.push({ field: `参数.${key}`, recorded, current: now, changed: recorded !== now });
    }
  } else {
    items.push({ field: '参数', recorded: recordedParams ? '（见明细）' : MANIFEST_UNKNOWN, current: currentParams ? '（见明细）' : MANIFEST_UNKNOWN, changed: false });
  }

  return { items, changed: items.some(item => item.changed) };
}

// 列表摘要：不带 params/dependencyConfig（列表体积极小化，全量走 read/export）。
function summarizeList(list: Manifest[]): ManifestSummary[] {
  return list.map(({ params: _params, dependencyConfig: _deps, ...summary }) => summary);
}
