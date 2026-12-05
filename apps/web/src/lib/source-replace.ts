/**
 * 资料重新导入/替换知识来源（#474 后端核心）。
 *
 * 契约要点（doc/V1.9.4_issues.md §#474 + 群内字段定稿）：
 * - 暂存 → 解析 → 校验成功 → 原子替换：解析全程发生在 staging 目录（pptx 图片先落
 *   `data/projects/<stagingId>/assets`），任何一步失败只清暂存，旧资料（sourceText/
 *   extraction.json/源文件/资源目录/分镜）零改动。
 * - 提交顺序：先文件换位（全部 aside 备份可回滚），最后单事务改 DB（CAS status='extracting'），
 *   DB 失败即按 aside 记录逐一回滚。
 * - 并发：claim 用 status CAS 原子占位（双击/并行第二个请求 409 project_busy）；
 *   `expectedUpdatedAt` 不一致 409 stale_source（旧弹窗过期提交不得覆盖新资料）。
 * - 后台运行期间每 20s 心跳 job.updatedAt：project-recovery 的 45s stale 抢占（会把
 *   任务重新入队跑旧资料抽取）因此不会打断进行中的替换。
 * - 成片/导出目录永不触碰；`invalidateStoryboard=true` 才清分镜与 checkpoint（A 案）。
 */
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { db } from './db';
import { extractText } from './pipeline';
import { getProjectLock } from './project-lock';
import { openReviewGate } from './review-gate';
import type { ExtractionMeta } from './extraction';

/** 与 project-lock.ts 的项目忙碌状态保持一致。 */
export const PROJECT_BUSY_STATUSES = ['created', 'extracting', 'analyzing', 'storyboarding', 'generating_audio', 'rendering', 'encoding'];

const ALLOWED_FILE_EXTENSIONS = new Set(['.pdf', '.md', '.markdown', '.pptx']);
const MAX_TEXT_LENGTH = 2_000_000;
const MIN_TEXT_LENGTH = 30;
const MAX_MARKDOWN_BYTES = 5 * 1024 * 1024;
const MAX_PPTX_BYTES = 100 * 1024 * 1024;
const HEARTBEAT_INTERVAL_MS = 20_000;

const dataProjectsRoot = () => resolve(process.cwd(), '../../data/projects');
const publicProjectsRoot = () => resolve(process.cwd(), 'public/projects');
const repoRoot = () => resolve(process.cwd(), '../..');

export function lockMessage(reason: string | null): string {
  return `项目正在执行${reason ? `（${reason}）` : ''}，完成前不能进行手动修改。`;
}

export function stagedSourcePath(stagingId: string, originalName: string): string {
  const extension = extname(originalName).toLowerCase() || '.bin';
  return join(dataProjectsRoot(), stagingId, `source${extension}`);
}

// ---------------------------------------------------------------- 纯函数（单测覆盖）

export type ValidateInput = { hasFile: boolean; fileExtension: string; fileSize: number; text: string };
export type ValidateResult = { ok: true } | { ok: false; error: string };

/** 与 create/extractText 同口径的输入校验；file 存在时 text 不参与（同 create 语义）。 */
export function validateReplaceInput(input: ValidateInput): ValidateResult {
  if (input.hasFile) {
    if (!ALLOWED_FILE_EXTENSIONS.has(input.fileExtension)) return { ok: false, error: '目前支持 PDF、PPTX、Markdown 文件或直接输入文本' };
    if (input.fileSize <= 0) return { ok: false, error: '文件内容为空' };
    if ((input.fileExtension === '.md' || input.fileExtension === '.markdown') && input.fileSize > MAX_MARKDOWN_BYTES) return { ok: false, error: 'Markdown 文件不能超过 5 MB' };
    if (input.fileExtension === '.pptx' && input.fileSize > MAX_PPTX_BYTES) return { ok: false, error: 'PPTX 文件不能超过 100 MB' };
    return { ok: true };
  }
  const trimmed = input.text.trim();
  if (!trimmed) return { ok: false, error: '请选择文件、粘贴网页地址或输入正文' };
  if (input.text.length > MAX_TEXT_LENGTH) return { ok: false, error: '正文需为 30 到 2000000 个字符' };
  if (/^https?:\/\//i.test(trimmed)) return { ok: true };
  if (trimmed.length < MIN_TEXT_LENGTH) return { ok: false, error: '正文需为 30 到 2000000 个字符' };
  return { ok: true };
}

/** pptx 资源路径内嵌了 python 收到的 projectId（stagingId），提交时改写回真实项目 id。 */
export function rewriteAssetPaths<T extends { path: string }>(assets: T[], stagingId: string, projectId: string): T[] {
  const from = `projects/${stagingId}/`;
  const to = `projects/${projectId}/`;
  return assets.map(asset => (asset.path.startsWith(from) ? { ...asset, path: to + asset.path.slice(from.length) } : asset));
}

/** claim CAS 失败后的错误归类：状态忙碌优先，其次过期（stale），兜底忙碌。 */
export function classifyClaimFailure(input: { currentStatus: string; currentUpdatedAtIso: string; expectedUpdatedAt?: string }): 'project_busy' | 'stale_source' {
  if (PROJECT_BUSY_STATUSES.includes(input.currentStatus)) return 'project_busy';
  if (input.expectedUpdatedAt && input.currentUpdatedAtIso !== input.expectedUpdatedAt) return 'stale_source';
  return 'project_busy';
}

// ---------------------------------------------------------------- 影响面（确认弹窗）

export type SourceReplaceImpact = {
  currentKind: string | null;
  filename: string | null;
  importMode: string;
  updatedAt: string;
  impact: { storyboardScenes: number; audioScenes: number; exports: number };
  reconfirm: { importMode: boolean };
  canReplace: boolean;
  blockedReason: string | null;
};

async function readExtractionMeta(projectId: string): Promise<(ExtractionMeta & Record<string, unknown>) | null> {
  try {
    return JSON.parse(await readFile(join(dataProjectsRoot(), projectId, 'extraction.json'), 'utf8')) as ExtractionMeta & Record<string, unknown>;
  } catch {
    return null;
  }
}

async function countExportedVideos(projectId: string): Promise<number> {
  try {
    const entries = await readdir(join(dataProjectsRoot(), projectId, 'outputs'));
    return entries.filter(name => name.toLowerCase().endsWith('.mp4')).length;
  } catch {
    return 0;
  }
}

export async function sourceReplaceImpact(projectId: string): Promise<SourceReplaceImpact | null> {
  // 先跑锁/恢复再读项目：recoverStuckProjects 可能改写 status（连带 updatedAt），
  // 若先读后恢复，返回的 updatedAt 会是旧值，前端拿它做 expectedUpdatedAt 必然 409 stale。
  const lock = await getProjectLock(projectId);
  const project = await db.project.findUnique({
    where: { id: projectId },
    select: { status: true, importMode: true, updatedAt: true },
  });
  if (!project) return null;
  const meta = await readExtractionMeta(projectId);
  const [storyboardScenes, audioScenes, exports] = await Promise.all([
    db.scene.count({ where: { projectId } }),
    db.scene.count({ where: { projectId, audioPath: { not: null } } }),
    countExportedVideos(projectId),
  ]);
  const currentKind = typeof meta?.kind === 'string' ? meta.kind : null;
  return {
    currentKind,
    filename: typeof meta?.filename === 'string' ? meta.filename : null,
    importMode: project.importMode,
    updatedAt: project.updatedAt.toISOString(),
    impact: { storyboardScenes, audioScenes, exports },
    reconfirm: { importMode: currentKind === 'pptx' },
    canReplace: !lock.locked,
    blockedReason: lock.locked ? lockMessage(lock.reason) : null,
  };
}

// ---------------------------------------------------------------- claim（原子占位）

export type ReplaceClaimInput = {
  file: File | null;
  text: string;
  importMode?: string;
  expectedUpdatedAt?: string;
  invalidateStoryboard?: boolean;
};

export type ClaimOutcome =
  | { ok: true; jobId: string; stagingId: string; previousStatus: string; importMode: string; stagedFile: { path: string; originalName: string } | null; text: string; invalidateStoryboard: boolean }
  | { ok: false; status: number; error: string; code: string };

/** 清理历史崩溃遗留的 staging 目录（本项目 id 前缀），不触碰任何在用数据。 */
async function cleanupStagingLeftovers(projectId: string): Promise<void> {
  const prefix = `${projectId}__st`;
  for (const root of [dataProjectsRoot(), publicProjectsRoot()]) {
    try {
      const entries = await readdir(root);
      await Promise.all(entries.filter(name => name.startsWith(prefix)).map(name => rm(join(root, name), { recursive: true, force: true }).catch(() => {})));
    } catch { /* 目录不存在 */ }
  }
}

/**
 * 原子占位：校验输入 → 清历史暂存 → status CAS（含 expectedUpdatedAt 过期防护）→ 建 extracting job。
 * 任何一步失败都不产生副作用（staging 写入先于 CAS，失败仅留下会被下次 claim 清理的暂存文件）。
 */
export async function claimSourceReplace(projectId: string, input: ReplaceClaimInput): Promise<ClaimOutcome> {
  const lock = await getProjectLock(projectId);
  if (!lock.exists) return { ok: false, status: 404, error: '项目不存在', code: 'not_found' };
  if (lock.locked) return { ok: false, status: 409, error: lockMessage(lock.reason), code: 'project_busy' };

  const project = await db.project.findUnique({
    where: { id: projectId },
    select: { status: true, importMode: true, updatedAt: true },
  });
  if (!project) return { ok: false, status: 404, error: '项目不存在', code: 'not_found' };

  const fileExtension = input.file ? extname(input.file.name).toLowerCase() : '';
  const validated = validateReplaceInput({
    hasFile: Boolean(input.file),
    fileExtension,
    fileSize: input.file?.size ?? 0,
    text: input.text,
  });
  if (!validated.ok) return { ok: false, status: 400, error: validated.error, code: 'validation' };

  const importMode = input.importMode === 'preserve' || input.importMode === 'rebuild' ? input.importMode : project.importMode;
  const expected = input.expectedUpdatedAt;
  if (expected && project.updatedAt.toISOString() !== expected) {
    return { ok: false, status: 409, error: '资料已在其他操作中更新，请关闭弹窗后重新打开重新导入', code: 'stale_source' };
  }

  await cleanupStagingLeftovers(projectId);

  const stagingId = `${projectId}__st${Date.now()}`;
  let jobId: string | null = null;
  let stagedFile: { path: string; originalName: string } | null = null;
  try {
    // 先原子占位再写暂存：409 路径不产生任何文件副作用。
    const claimed = await db.project.updateMany({
      where: {
        id: projectId,
        status: { notIn: PROJECT_BUSY_STATUSES },
        ...(expected ? { updatedAt: new Date(expected) } : {}),
      },
      data: { status: 'extracting', ...(importMode !== project.importMode ? { importMode } : {}) },
    });
    if (!claimed.count) {
      const current = await db.project.findUnique({ where: { id: projectId }, select: { status: true, updatedAt: true } });
      if (!current) return { ok: false, status: 404, error: '项目不存在', code: 'not_found' };
      const code = classifyClaimFailure({
        currentStatus: current.status,
        currentUpdatedAtIso: current.updatedAt.toISOString(),
        expectedUpdatedAt: expected,
      });
      return code === 'stale_source'
        ? { ok: false, status: 409, error: '资料已在其他操作中更新，请关闭弹窗后重新打开重新导入', code }
        : { ok: false, status: 409, error: lockMessage(current.status), code };
    }
    const job = await db.job.create({
      data: {
        projectId,
        kind: 'storyboard',
        stage: 'extracting',
        status: 'queued',
        inputJson: JSON.stringify({ replace: true, stagingId, previousStatus: project.status, invalidateStoryboard: input.invalidateStoryboard === true }),
      },
    });
    jobId = job.id;
    if (input.file) {
      const path = stagedSourcePath(stagingId, input.file.name);
      await mkdir(join(dataProjectsRoot(), stagingId), { recursive: true });
      await writeFile(path, Buffer.from(await input.file.arrayBuffer()));
      stagedFile = { path, originalName: input.file.name };
    }
    return {
      ok: true,
      jobId: job.id,
      stagingId,
      previousStatus: project.status,
      importMode,
      stagedFile,
      text: input.text,
      invalidateStoryboard: input.invalidateStoryboard === true,
    };
  } catch (error) {
    // 占位成功但后续失败：把状态/刚建的 job/暂存一并还原，绝不留下半成品。
    await db.project.updateMany({ where: { id: projectId, status: 'extracting' }, data: { status: project.status } }).catch(() => {});
    if (jobId) await db.job.deleteMany({ where: { id: jobId, status: 'queued' } }).catch(() => {});
    await rm(join(dataProjectsRoot(), stagingId), { recursive: true, force: true }).catch(() => {});
    await rm(join(publicProjectsRoot(), stagingId), { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

// ---------------------------------------------------------------- 后台执行（暂存→解析→提交）

export type ReplaceRun = {
  jobId: string;
  projectId: string;
  stagingId: string;
  previousStatus: string;
  importMode: string;
  invalidateStoryboard: boolean;
  stagedFile: { path: string; originalName: string } | null;
  text: string;
};

type AsideEntry = { restore: Array<{ aside: string; original: string }>; discard: string[] };

function asideName(path: string, epoch: number): string {
  return `${path}.replaced-${epoch}`;
}

/** 成功提交后清空本项目所有 `.replaced-*` 备份与 staging 残留（只在成功路径调用）。 */
async function garbageCollectReplacement(projectId: string, stagingId: string): Promise<void> {
  await rm(join(dataProjectsRoot(), stagingId), { recursive: true, force: true }).catch(() => {});
  await rm(join(publicProjectsRoot(), stagingId), { recursive: true, force: true }).catch(() => {});
  for (const root of [join(dataProjectsRoot(), projectId), join(publicProjectsRoot(), projectId)]) {
    try {
      const entries = await readdir(root);
      await Promise.all(entries.filter(name => name.includes('.replaced-')).map(name => rm(join(root, name), { recursive: true, force: true }).catch(() => {})));
    } catch { /* 目录可能不存在 */ }
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * 提交：文件换位（aside 可回滚）→ 单事务 DB CAS → 成功后 GC。
 * 任何一步抛错都先按 aside 记录回滚文件，再向上抛（由 runSourceReplace 统一失败收尾）。
 */
async function commitReplacement(run: ReplaceRun, extracted: { text: string; assets: { path: string; name: string }[]; meta: ExtractionMeta }): Promise<void> {
  const projectRoot = join(dataProjectsRoot(), run.projectId);
  const stagingRoot = join(dataProjectsRoot(), run.stagingId);
  const publicRoot = join(publicProjectsRoot(), run.projectId);
  const publicStaging = join(publicProjectsRoot(), run.stagingId);
  const repo = repoRoot();
  const epoch = Date.now();
  const aside: AsideEntry = { restore: [], discard: [] };
  const deployed: string[] = [];
  const written: string[] = [];
  // DB 提交成功后绝不能再回滚文件（否则文件回退而 DB 已是新资料）。
  let dbCommitted = false;

  const moveAside = async (original: string) => {
    if (!(await exists(original))) return;
    const backup = asideName(original, epoch);
    await rename(original, backup);
    aside.restore.push({ aside: backup, original });
  };
  const rollbackFiles = async () => {
    for (const entry of [...aside.restore].reverse()) {
      await rm(entry.original, { recursive: true, force: true }).catch(() => {});
      await rename(entry.aside, entry.original).catch(() => {});
    }
    for (const path of [...written, ...deployed]) await rm(path, { recursive: true, force: true }).catch(() => {});
  };

  try {
    const project = await db.project.findUniqueOrThrow({ where: { id: run.projectId }, select: { sourcePath: true } });

    // 1) 源文件：旧文件 aside → 暂存文件 rename 到位；无文件来源（url/text）则旧源文件退役。
    let newSourcePath: string | null = null;
    if (run.stagedFile && await exists(run.stagedFile.path)) {
      const extension = extname(run.stagedFile.path);
      const target = join(projectRoot, `source${extension}`);
      if (project.sourcePath) {
        const oldAbsolute = resolve(repo, project.sourcePath);
        if (oldAbsolute !== target) await moveAside(oldAbsolute);
        else await moveAside(target);
      } else if (await exists(target)) {
        await moveAside(target);
      }
      await rename(run.stagedFile.path, target);
      deployed.push(target);
      newSourcePath = `data/projects/${run.projectId}/source${extension}`;
    } else if (project.sourcePath) {
      await moveAside(resolve(repo, project.sourcePath));
    }

    // 2) extraction.json：aside 旧 → 写 tmp → rename 落位（同卷原子）。
    const extractionTarget = join(projectRoot, 'extraction.json');
    if (await exists(extractionTarget)) await moveAside(extractionTarget);
    const extractionTmp = `${extractionTarget}.tmp-${epoch}`;
    await writeFile(extractionTmp, JSON.stringify(extracted.meta), 'utf8');
    await rename(extractionTmp, extractionTarget);
    written.push(extractionTarget);

    // 3) 资源目录：新 pptx 资源换入（旧 aside），无新资源则旧资源退役（跨类型清理）。
    const oldAssets = join(projectRoot, 'assets');
    const newAssets = join(stagingRoot, 'assets');
    const oldPublic = join(publicRoot, 'assets');
    const newPublic = join(publicStaging, 'assets');
    let assetsJson = '[]';
    if (await exists(newAssets) || await exists(newPublic)) {
      await moveAside(oldAssets);
      await moveAside(oldPublic);
      if (await exists(newAssets)) { await rename(newAssets, oldAssets); deployed.push(oldAssets); }
      if (await exists(newPublic)) { await rename(newPublic, oldPublic); deployed.push(oldPublic); }
      assetsJson = JSON.stringify(rewriteAssetPaths(extracted.assets, run.stagingId, run.projectId));
    } else {
      await moveAside(oldAssets);
      await moveAside(oldPublic);
    }

    // 4) DB 单事务提交（CAS status='extracting'；失败回滚全部文件换位）。
    const committed = await db.$transaction(async tx => {
      const updated = await tx.project.updateMany({
        where: { id: run.projectId, status: 'extracting' },
        data: { sourceText: extracted.text, sourcePath: newSourcePath, assetsJson, status: 'awaiting_source_review' },
      });
      if (!updated.count) return false;
      if (run.invalidateStoryboard) {
        await tx.scene.deleteMany({ where: { projectId: run.projectId } });
        await tx.project.update({ where: { id: run.projectId }, data: { storyboardJson: null } });
      }
      await tx.job.update({
        where: { id: run.jobId },
        data: { status: 'completed', stage: 'awaiting_source_review', progress: JSON.stringify({ message: '新资料已替换，请预览确认后生成分镜' }) },
      });
      return true;
    });
    if (!committed) throw new Error('项目状态已变化，替换未提交（原资料保持不变）');
    dbCommitted = true;

    // #342：源替换等同源解析完成——开 script 文案节点（开关未启用零副作用）。
    await openReviewGate(run.projectId, 'script', '资料替换完成，文案待人工审核');

    // 5) 提交成功：清 staging、旧备份与旧资料解析缓存（checkpoint/章节缓存按新资料重建）。
    await garbageCollectReplacement(run.projectId, run.stagingId);
    await rm(join(projectRoot, 'storyboard-checkpoint.json'), { force: true }).catch(() => {});
    await rm(join(projectRoot, 'chapters.json'), { force: true }).catch(() => {});
  } catch (error) {
    if (!dbCommitted) await rollbackFiles();
    throw error;
  }
}

/** 后台执行入口：永不抛错（after() 内运行），失败只收尾自己的 job/状态/暂存。 */
export async function runSourceReplace(run: ReplaceRun): Promise<void> {
  const heartbeat = setInterval(() => {
    void db.job
      .update({ where: { id: run.jobId }, data: { progress: JSON.stringify({ phase: 'extracting', message: '正在解析新资料' }) } })
      .catch(() => {});
  }, HEARTBEAT_INTERVAL_MS);
  (heartbeat as unknown as { unref?: () => void }).unref?.();
  try {
    await db.job.update({ where: { id: run.jobId }, data: { status: 'running', startedAt: new Date() } });
    const file = run.stagedFile
      ? new File([await readFile(run.stagedFile.path)], run.stagedFile.originalName)
      : null;
    const extracted = await extractText(file, run.text, run.stagingId, run.importMode);
    if (!extracted.text.trim()) throw new Error('新资料解析结果为空，已保留原有资料');
    if (extracted.text.trim().length < MIN_TEXT_LENGTH) throw new Error('新资料正文少于 30 个字符，已保留原有资料');
    if (extracted.text.length > MAX_TEXT_LENGTH) throw new Error('新资料正文超过 2000000 字符，已保留原有资料');
    await commitReplacement(run, extracted);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await db.job
      .update({ where: { id: run.jobId }, data: { status: 'failed', stage: 'extracting', error: message, progress: null } })
      .catch(() => {});
    // 只有状态仍是我们占的 extracting 才回滚，避免覆盖其他流程的状态变更。
    await db.project
      .updateMany({ where: { id: run.projectId, status: 'extracting' }, data: { status: run.previousStatus } })
      .catch(() => {});
    await rm(join(dataProjectsRoot(), run.stagingId), { recursive: true, force: true }).catch(() => {});
    await rm(join(publicProjectsRoot(), run.stagingId), { recursive: true, force: true }).catch(() => {});
    console.warn(`[source-replace] 重新导入失败 project=${run.projectId}: ${message}`);
  } finally {
    clearInterval(heartbeat);
  }
}
