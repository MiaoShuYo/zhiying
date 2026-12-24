/**
 * #372 基准库文件存储（P3）：运行目录只读读取、评分/阈值版本原子写。
 * 目录约定（与设计 §5.1 一致）：
 *   <storage>/runs/<runId>/{manifest.json,results.jsonl,report.json,report.md}
 *   <storage>/ratings/<runId>.json         人工评分/模型裁判记录
 *   <storage>/gates/<gateVersion>.json     版本化阈值表
 *   <storage>/comparisons/<compareId>.json|.md（由 runner/compare 的 writeComparison 写）
 * 存储根默认解析为仓库根 data/benchmarks；可用 BENCH_STORAGE 覆盖（测试隔离用）。
 */
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { BenchRating } from './ratings';
import type { GateThresholds, RunManifest, RunReport, SampleResult } from './runner';
import { DEFAULT_GATE_VERSION, DEFAULT_THRESHOLDS } from './runner';
import { BenchError } from './errors';

export const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;
export const GATE_VERSION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,40}$/;

/** 仓储根：优先 BENCH_STORAGE；否则从 cwd 向上找工作区根（含 apps/web 与 package.json）。 */
export function resolveBenchStorageDir(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): string {
  const explicit = env.BENCH_STORAGE?.trim();
  if (explicit) return resolve(explicit);
  let dir = resolve(cwd);
  for (let depth = 0; depth < 6; depth += 1) {
    if (existsSync(join(dir, 'apps', 'web')) && existsSync(join(dir, 'package.json'))) {
      return join(dir, 'data', 'benchmarks');
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return join(resolve(cwd), 'data', 'benchmarks');
}

export function runDirOf(storageDir: string, runId: string): string {
  return join(storageDir, 'runs', runId);
}

export async function writeAtomic(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${Math.random().toString(36).slice(2, 10)}.tmp`;
  await writeFile(temporary, content, 'utf8');
  await rename(temporary, path);
}

export async function writeAtomicJson(path: string, value: unknown): Promise<void> {
  await writeAtomic(path, `${JSON.stringify(value, null, 2)}\n`);
}

export async function readTextIfExists(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export async function readJsonIfExists<T>(path: string): Promise<T | null> {
  const text = await readTextIfExists(path);
  if (text === null) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

export async function readJsonStrict<T>(path: string, what: string): Promise<T | null> {
  const text = await readTextIfExists(path);
  if (text === null) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new BenchError(500, 'run_corrupt', `${what} 已损坏，无法解析：${path}`);
  }
}

/** 校验 runId：只允许字母数字开头 + `._-`，杜绝路径穿越。 */
export function assertRunId(runId: unknown): string {
  if (typeof runId !== 'string' || !RUN_ID_PATTERN.test(runId)) {
    throw new BenchError(400, 'invalid_run_id', 'runId 非法：只允许字母数字开头，由字母、数字、点、下划线、连字符组成（最长 121）');
  }
  return runId;
}

function parseJsonl<T>(text: string, what: string): T[] {
  const rows: T[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      rows.push(JSON.parse(line) as T);
    } catch {
      throw new BenchError(500, 'run_corrupt', `${what} 存在无法解析的行`);
    }
  }
  return rows;
}

export type StoredRunSnapshot = { manifest: RunManifest; report: RunReport | null; results: SampleResult[]; reportMd: string | null };

/** 读取一个已落盘 run 的 manifest/report/results；不存在 → 404 run_not_found。 */
export async function readRunSnapshot(runIdInput: unknown, storageDir: string = resolveBenchStorageDir()): Promise<StoredRunSnapshot> {
  const runId = assertRunId(runIdInput);
  const dir = runDirOf(storageDir, runId);
  const manifest = await readJsonStrict<RunManifest>(join(dir, 'manifest.json'), `manifest.json（${runId}）`);
  if (!manifest) throw new BenchError(404, 'run_not_found', `运行不存在：${runId}`);
  const report = await readJsonStrict<RunReport>(join(dir, 'report.json'), `report.json（${runId}）`);
  const resultsText = await readTextIfExists(join(dir, 'results.jsonl'));
  const results = resultsText === null ? [] : parseJsonl<SampleResult>(resultsText, `results.jsonl（${runId}）`);
  const reportMd = await readTextIfExists(join(dir, 'report.md'));
  return { manifest, report, results, reportMd };
}

export type StoredRunSummary = {
  runId: string;
  status: RunManifest['status'];
  configId: string;
  configType: RunManifest['config']['configType'];
  model: string;
  promptId: string;
  promptVersion: string;
  datasetVersion: string;
  datasetHash: string;
  cacheState: RunManifest['cacheState'];
  startedAt: string;
  endedAt: string | null;
  gateVerdict: RunReport['gate']['verdict'] | null;
  humanReview: RunReport['evaluators']['human']['status'] | null;
  resultsCount: number;
};

/** 列出全部已落盘 run（按 startedAt 倒序）；损坏目录跳过并在损坏列表里体现，不拖垮列表。 */
export async function listStoredRuns(storageDir: string = resolveBenchStorageDir()): Promise<{ runs: StoredRunSummary[]; corrupt: string[] }> {
  const runsRoot = join(storageDir, 'runs');
  let entries: Array<{ name: string; isDirectory: () => boolean }>;
  try {
    entries = await readdir(runsRoot, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { runs: [], corrupt: [] };
    throw error;
  }
  const runs: StoredRunSummary[] = [];
  const corrupt: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !RUN_ID_PATTERN.test(entry.name)) continue;
    const dir = join(runsRoot, entry.name);
    const manifest = await readJsonIfExists<RunManifest>(join(dir, 'manifest.json'));
    if (!manifest) {
      corrupt.push(entry.name);
      continue;
    }
    const report = await readJsonIfExists<RunReport>(join(dir, 'report.json'));
    const resultsText = await readTextIfExists(join(dir, 'results.jsonl'));
    const resultsCount = resultsText ? resultsText.split(/\r?\n/).filter(line => line.trim()).length : 0;
    runs.push({
      runId: manifest.runId,
      status: manifest.status,
      configId: manifest.config.configId,
      configType: manifest.config.configType,
      model: manifest.config.model,
      promptId: manifest.config.promptId,
      promptVersion: manifest.config.promptVersion,
      datasetVersion: manifest.datasetVersion,
      datasetHash: manifest.datasetHash,
      cacheState: manifest.cacheState,
      startedAt: manifest.startedAt,
      endedAt: manifest.endedAt,
      gateVerdict: report?.gate.verdict ?? null,
      humanReview: report?.evaluators.human.status ?? null,
      resultsCount,
    });
  }
  runs.sort((a, b) => (a.startedAt < b.startedAt ? 1 : a.startedAt > b.startedAt ? -1 : a.runId.localeCompare(b.runId)));
  return { runs, corrupt };
}

// ---------------------------------------------------------------------------
// 评分记录：<storage>/ratings/<runId>.json
// ---------------------------------------------------------------------------

export type RatingsFile = { schemaVersion: 1; runId: string; ratings: BenchRating[] };

export async function loadRatings(runIdInput: unknown, storageDir: string = resolveBenchStorageDir()): Promise<BenchRating[]> {
  const runId = assertRunId(runIdInput);
  const file = await readJsonStrict<RatingsFile>(join(storageDir, 'ratings', `${runId}.json`), `ratings/${runId}.json`);
  if (!file) return [];
  if (!Array.isArray(file.ratings)) throw new BenchError(500, 'run_corrupt', `ratings/${runId}.json 缺少 ratings 数组`);
  return file.ratings;
}

export async function saveRatings(runIdInput: unknown, ratings: BenchRating[], storageDir: string = resolveBenchStorageDir()): Promise<void> {
  const runId = assertRunId(runIdInput);
  const file: RatingsFile = { schemaVersion: 1, runId, ratings };
  await writeAtomicJson(join(storageDir, 'ratings', `${runId}.json`), file);
}

// ---------------------------------------------------------------------------
// 版本化阈值表：<storage>/gates/<gateVersion>.json
// ---------------------------------------------------------------------------

export type StoredGate = { schemaVersion: 1; gateVersion: string; thresholds: GateThresholds; updatedAt: string };

export async function loadGate(gateVersionInput: unknown, storageDir: string = resolveBenchStorageDir()): Promise<StoredGate> {
  if (typeof gateVersionInput !== 'string' || !GATE_VERSION_PATTERN.test(gateVersionInput)) {
    throw new BenchError(400, 'invalid_gate', 'gateVersion 非法：只允许字母数字开头，由字母、数字、点、下划线、连字符组成（最长 41）');
  }
  const stored = await readJsonStrict<StoredGate>(join(storageDir, 'gates', `${gateVersionInput}.json`), `gates/${gateVersionInput}.json`);
  if (stored) return stored;
  if (gateVersionInput === DEFAULT_GATE_VERSION) {
    return { schemaVersion: 1, gateVersion: DEFAULT_GATE_VERSION, thresholds: { ...DEFAULT_THRESHOLDS }, updatedAt: 'builtin' };
  }
  throw new BenchError(404, 'gate_not_found', `阈值版本不存在：${gateVersionInput}`);
}

export async function listGates(storageDir: string = resolveBenchStorageDir()): Promise<StoredGate[]> {
  const gatesRoot = join(storageDir, 'gates');
  let names: string[];
  try {
    names = (await readdir(gatesRoot)).filter(name => name.endsWith('.json'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') names = [];
    else throw error;
  }
  const gates: StoredGate[] = [];
  for (const name of names) {
    const parsed = await readJsonIfExists<StoredGate>(join(gatesRoot, name));
    if (parsed) gates.push(parsed);
  }
  if (!gates.some(gate => gate.gateVersion === DEFAULT_GATE_VERSION)) {
    gates.push({ schemaVersion: 1, gateVersion: DEFAULT_GATE_VERSION, thresholds: { ...DEFAULT_THRESHOLDS }, updatedAt: 'builtin' });
  }
  gates.sort((a, b) => a.gateVersion.localeCompare(b.gateVersion));
  return gates;
}

export async function saveGate(gate: StoredGate, storageDir: string = resolveBenchStorageDir()): Promise<void> {
  await writeAtomicJson(join(storageDir, 'gates', `${gate.gateVersion}.json`), gate);
}
