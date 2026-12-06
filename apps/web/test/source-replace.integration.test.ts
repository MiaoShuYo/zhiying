/**
 * #474 资料重新导入端到端（沙箱 SQLite + 沙箱 data/public 目录，不碰真实项目数据）。
 *
 * 覆盖契约关键项：影响面统计、原子占位（双击 409 / 过期 409）、成功替换（源文件/
 * extraction.json/资源目录/缓存换新、默认保留分镜）、失败零副作用（状态回滚、旧资料
 * 完整、staging 清理）、invalidateStoryboard 只清分镜不动成片、GET /source 的 replace 块。
 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

type AnyDb = typeof import('../src/lib/db').db;
type ReplaceRouteModule = {
  GET: (request: Request, context: { params: Promise<{ id: string }> }) => Promise<Response>;
  POST: (request: Request, context: { params: Promise<{ id: string }> }) => Promise<Response>;
};
type SourceRoute = { GET: (request: Request, context: { params: Promise<{ id: string }> }) => Promise<Response> };

let repository = '';
let originalCwd = '';
let originalDatabaseUrl: string | undefined;
let sandbox = '';
let db: AnyDb;
let replaceRoute: ReplaceRouteModule;
let sourceRoute: SourceRoute;
let sourceReplace: typeof import('../src/lib/source-replace');

const OLD_TEXT = '这是替换前的旧资料正文，明确超过三十个字符以通过恢复与校验的长度要求。';
const NEW_TEXT = '# 新资料\n\n这是替换后的新资料正文，同样超过三十个字符以通过下游生成的长度要求。';

const params = (id: string) => ({ params: Promise.resolve({ id }) });
const get = (route: { GET: ReplaceRouteModule['GET'] }, id: string) => route.GET(new Request('http://localhost/api'), params(id));

before(async () => {
  repository = process.cwd();
  originalCwd = repository;
  originalDatabaseUrl = process.env.DATABASE_URL;
  sandbox = join(repository, 'data', `test-source-replace-${randomUUID()}`);
  await mkdir(join(sandbox, 'apps', 'web'), { recursive: true });
  process.env.DATABASE_URL = `file:${join(sandbox, 'test.db').replaceAll('\\', '/')}`;
  const sql = execFileSync(
    process.execPath,
    [join(repository, 'apps/web/node_modules/prisma/build/index.js'), 'migrate', 'diff', '--from-empty', '--to-schema-datamodel', join(repository, 'apps/web/prisma/schema.prisma'), '--script'],
    { env: process.env, encoding: 'utf8' },
  );
  const database = new DatabaseSync(join(sandbox, 'test.db'));
  database.exec(sql);
  database.close();
  process.chdir(join(sandbox, 'apps', 'web'));
  db = (await import('../src/lib/db')).db;
  sourceReplace = await import('../src/lib/source-replace');
  replaceRoute = await import('../src/app/api/projects/[id]/source/replace/route');
  sourceRoute = await import('../src/app/api/projects/[id]/source/route');
});

after(async () => {
  await db?.$disconnect().catch(() => {});
  process.chdir(originalCwd);
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalDatabaseUrl;
  await rm(sandbox, { recursive: true, force: true }).catch(() => {});
});

async function createFixtureProject(label: string, status = 'awaiting_source_review'): Promise<{ id: string; updatedAt: string }> {
  const id = `p${randomUUID().replace(/-/g, '').slice(0, 20)}`;
  const project = await db.project.create({
    data: { name: `重新导入测试-${label}`, sourceText: OLD_TEXT, status, styleId: 'minimal-tech', importMode: 'rebuild' },
  });
  const root = join(sandbox, 'data', 'projects', project.id);
  const publicRoot = join(sandbox, 'apps', 'web', 'public', 'projects', project.id);
  await mkdir(join(root, 'assets'), { recursive: true });
  await mkdir(join(publicRoot, 'assets'), { recursive: true });
  await writeFile(join(root, 'source.md'), OLD_TEXT, 'utf8');
  await writeFile(join(root, 'extraction.json'), JSON.stringify({ kind: 'markdown', trust: 'untrusted', filename: 'old.md', extractedAt: '2026-12-01T00:00:00.000Z' }), 'utf8');
  await writeFile(join(root, 'assets', 'old.png'), 'old-image', 'utf8');
  await writeFile(join(publicRoot, 'assets', 'old.png'), 'old-image', 'utf8');
  await writeFile(join(root, 'storyboard-checkpoint.json'), '{"stale":true}', 'utf8');
  await writeFile(join(root, 'chapters.json'), '[]', 'utf8');
  await mkdir(join(root, 'outputs'), { recursive: true });
  await writeFile(join(root, 'outputs', 'keep.mp4'), 'video-bytes', 'utf8');
  await db.scene.create({
    data: { id: `${id}-scene1`, projectId: project.id, orderIndex: 0, type: 'text', title: '旧分镜', narration: '旧旁白', visualJson: '{}', audioPath: 'data/audio/old.wav' },
  });
  const fresh = await db.project.findUniqueOrThrow({ where: { id: project.id }, select: { updatedAt: true } });
  return { id: project.id, updatedAt: fresh.updatedAt.toISOString() };
}

function markdownFile(content = NEW_TEXT, name = 'new.md'): File {
  return new File([content], name, { type: 'text/markdown' });
}

test('#474 影响面：计数、当前类型、可替换与 updatedAt 锚点', async () => {
  const { id, updatedAt } = await createFixtureProject('impact');
  const response = await get(replaceRoute, id);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.currentKind, 'markdown');
  assert.equal(body.filename, 'old.md');
  assert.equal(body.importMode, 'rebuild');
  assert.equal(body.updatedAt, updatedAt);
  assert.deepEqual(body.impact, { storyboardScenes: 1, audioScenes: 1, exports: 1 });
  assert.equal(body.reconfirm.importMode, false, 'markdown 当前资料不触发 PPTX 重新确认');
  assert.equal(body.canReplace, true);
  assert.equal(body.blockedReason, null);
});

test('#474 原子占位：双击第二发 409 project_busy，过期锚点 409 stale_source', async () => {
  const { id, updatedAt } = await createFixtureProject('claim');
  const first = await sourceReplace.claimSourceReplace(id, { file: markdownFile(), text: '', expectedUpdatedAt: updatedAt });
  assert.equal(first.ok, true);
  if (!first.ok) return;

  const duplicate = await sourceReplace.claimSourceReplace(id, { file: markdownFile(), text: '', expectedUpdatedAt: updatedAt });
  assert.equal(duplicate.ok, false);
  if (!duplicate.ok) {
    assert.equal(duplicate.status, 409);
    assert.equal(duplicate.code, 'project_busy');
    assert.match(duplicate.error, /项目正在执行/);
  }
  const stagingDirs = (await readdir(join(sandbox, 'data', 'projects'))).filter(name => name.startsWith(`${id}__st`));
  assert.equal(stagingDirs.length, 1, '被拒的第二发不得留下暂存目录（只有赢家那一份）');

  // 还原占位，另测过期锚点（不跑解析）。
  await db.project.update({ where: { id }, data: { status: 'awaiting_source_review' } });
  await db.job.delete({ where: { id: first.ok ? first.jobId : '' } }).catch(() => {});
  const stale = await sourceReplace.claimSourceReplace(id, { file: markdownFile(), text: '', expectedUpdatedAt: '2020-01-01T00:00:00.000Z' });
  assert.equal(stale.ok, false);
  if (!stale.ok) {
    assert.equal(stale.status, 409);
    assert.equal(stale.code, 'stale_source');
  }
  // 校验失败同步返回 400，不产生 job。
  const invalid = await sourceReplace.claimSourceReplace(id, { file: null, text: '太短' });
  assert.equal(invalid.ok, false);
  if (!invalid.ok) assert.equal(invalid.status, 400);
});

test('#474 成功替换：源/解析/资源/缓存换新，默认保留分镜与成片', async () => {
  const { id, updatedAt } = await createFixtureProject('success');
  const claim = await sourceReplace.claimSourceReplace(id, { file: markdownFile(), text: '', expectedUpdatedAt: updatedAt, importMode: 'rebuild' });
  assert.equal(claim.ok, true);
  if (!claim.ok) return;
  assert.equal((await db.project.findUniqueOrThrow({ where: { id }, select: { status: true } })).status, 'extracting');

  await sourceReplace.runSourceReplace({
    jobId: claim.jobId,
    projectId: id,
    stagingId: claim.stagingId,
    previousStatus: claim.previousStatus,
    importMode: claim.importMode,
    invalidateStoryboard: claim.invalidateStoryboard,
    stagedFile: claim.stagedFile,
    text: claim.text,
  });

  const project = await db.project.findUniqueOrThrow({ where: { id } });
  assert.equal(project.status, 'awaiting_source_review');
  assert.equal(project.sourceText, NEW_TEXT, 'sourceText 必须是新资料');
  const root = join(sandbox, 'data', 'projects', id);
  assert.equal(await readFile(join(root, 'source.md'), 'utf8'), NEW_TEXT, '源文件已换新');
  const meta = JSON.parse(await readFile(join(root, 'extraction.json'), 'utf8'));
  assert.equal(meta.kind, 'markdown');
  assert.equal(meta.filename, 'new.md');
  assert.equal(existsSync(join(root, 'assets')), false, '无新资源时旧资源目录必须被清理');
  assert.equal(existsSync(join(sandbox, 'apps', 'web', 'public', 'projects', id, 'assets')), false, 'public 旧资源同步清理');
  assert.equal(existsSync(join(root, 'storyboard-checkpoint.json')), false, '旧资料 checkpoint 必须失效');
  assert.equal(existsSync(join(root, 'outputs', 'keep.mp4')), true, '历史成片不得删除');
  assert.equal(await db.scene.count({ where: { projectId: id } }), 1, 'A 案：默认保留旧分镜行');
  assert.equal(existsSync(join(sandbox, 'data', 'projects', claim.stagingId)), false, 'staging 必须清理');
  const job = await db.job.findUniqueOrThrow({ where: { id: claim.jobId } });
  assert.equal(job.status, 'completed');
  assert.equal(job.stage, 'awaiting_source_review');

  const source = await get(sourceRoute, id);
  const sourceBody = await source.json();
  assert.equal(sourceBody.replace.inProgress, false);
  assert.equal(sourceBody.replace.error, null);
  assert.equal(sourceBody.extraction.filename, 'new.md');
});

test('#474 失败零副作用：解析失败回滚状态、旧资料与分镜完整、staging 清理', async () => {
  const { id, updatedAt } = await createFixtureProject('failure');
  const before = await db.project.findUniqueOrThrow({ where: { id }, select: { sourceText: true, sourcePath: true, assetsJson: true, status: true } });
  const claim = await sourceReplace.claimSourceReplace(id, { file: null, text: 'http://127.0.0.1:9/unreachable-page-for-test', expectedUpdatedAt: updatedAt });
  assert.equal(claim.ok, true);
  if (!claim.ok) return;

  await sourceReplace.runSourceReplace({
    jobId: claim.jobId,
    projectId: id,
    stagingId: claim.stagingId,
    previousStatus: claim.previousStatus,
    importMode: claim.importMode,
    invalidateStoryboard: claim.invalidateStoryboard,
    stagedFile: claim.stagedFile,
    text: claim.text,
  });

  const afterProject = await db.project.findUniqueOrThrow({ where: { id } });
  assert.equal(afterProject.status, 'awaiting_source_review', '失败必须回滚到替换前状态');
  assert.equal(afterProject.sourceText, before.sourceText, '旧正文保持不变');
  assert.equal(afterProject.sourcePath, before.sourcePath);
  assert.equal(afterProject.assetsJson, before.assetsJson);
  const root = join(sandbox, 'data', 'projects', id);
  assert.equal(await readFile(join(root, 'source.md'), 'utf8'), OLD_TEXT, '旧源文件保持不变');
  assert.equal(JSON.parse(await readFile(join(root, 'extraction.json'), 'utf8')).filename, 'old.md', '旧解析保持不变');
  assert.equal(existsSync(join(root, 'assets', 'old.png')), true, '旧资源保持不变');
  assert.equal(await db.scene.count({ where: { projectId: id } }), 1, '旧分镜保持不变');
  assert.equal(existsSync(join(sandbox, 'data', 'projects', claim.stagingId)), false, '失败后 staging 必须清理');
  const job = await db.job.findUniqueOrThrow({ where: { id: claim.jobId } });
  assert.equal(job.status, 'failed');
  assert.ok((job.error ?? '').length > 0, '失败 job 必须带真实原因');

  const source = await get(sourceRoute, id);
  const sourceBody = await source.json();
  assert.equal(sourceBody.replace.inProgress, false);
  assert.ok(sourceBody.replace.error, 'GET /source 必须暴露失败原因供前端展示');
  assert.equal(sourceBody.sourceText, OLD_TEXT);
});

test('#474 invalidateStoryboard=true：清分镜与成片保留，POST 校验路径同步返回', async () => {
  const { id, updatedAt } = await createFixtureProject('invalidate');
  const claim = await sourceReplace.claimSourceReplace(id, { file: markdownFile(), text: '', expectedUpdatedAt: updatedAt, invalidateStoryboard: true });
  assert.equal(claim.ok, true);
  if (!claim.ok) return;
  await sourceReplace.runSourceReplace({
    jobId: claim.jobId,
    projectId: id,
    stagingId: claim.stagingId,
    previousStatus: claim.previousStatus,
    importMode: claim.importMode,
    invalidateStoryboard: claim.invalidateStoryboard,
    stagedFile: claim.stagedFile,
    text: claim.text,
  });
  const project = await db.project.findUniqueOrThrow({ where: { id }, select: { status: true, storyboardJson: true } });
  assert.equal(project.status, 'awaiting_source_review');
  assert.equal(project.storyboardJson, null, '显式失效时清空分镜');
  assert.equal(await db.scene.count({ where: { projectId: id } }), 0, '显式失效时删除分镜行');
  assert.equal(existsSync(join(sandbox, 'data', 'projects', id, 'outputs', 'keep.mp4')), true, '成片永不删除');

  // POST 路由同步校验路径（不进入 after 成功分支）：非法格式 400、过期 409。
  const form = new FormData();
  form.set('file', new File(['x'], 'notes.txt'));
  const bad = await replaceRoute.POST(new Request('http://localhost/api', { method: 'POST', body: form }), params(id));
  assert.equal(bad.status, 400);
  const badBody = await bad.json();
  assert.equal(badBody.code, 'validation');

  const staleForm = new FormData();
  staleForm.set('file', markdownFile());
  staleForm.set('expectedUpdatedAt', '2020-01-01T00:00:00.000Z');
  const stale = await replaceRoute.POST(new Request('http://localhost/api', { method: 'POST', body: staleForm }), params(id));
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).code, 'stale_source');
});

test('#474 影响面锚点取自恢复之后：可恢复状态夹具不会产生必然 stale 的 updatedAt', async () => {
  // 夹具停在 analyzing（无活动 job）：getProjectLock 内的 recoverStuckProjects 会释放它并
  // 连带 bump updatedAt——影响面必须返回恢复后的值，否则前端拿锚点提交永远 409 stale_source。
  const { id } = await createFixtureProject('recover-anchor', 'analyzing');
  const response = await get(replaceRoute, id);
  assert.equal(response.status, 200);
  const body = await response.json();
  const project = await db.project.findUniqueOrThrow({ where: { id }, select: { status: true, updatedAt: true } });
  assert.equal(project.status, 'awaiting_source_review', '恢复已释放 analyzing 夹具');
  assert.equal(body.updatedAt, project.updatedAt.toISOString(), '锚点必须是恢复之后的 updatedAt');
  const claim = await sourceReplace.claimSourceReplace(id, { file: markdownFile(), text: '', expectedUpdatedAt: body.updatedAt });
  assert.equal(claim.ok, true, '用影响面锚点提交不得被判 stale_source');
  if (claim.ok) {
    await db.project.update({ where: { id }, data: { status: 'awaiting_source_review' } });
    await db.job.delete({ where: { id: claim.jobId } }).catch(() => {});
    await rm(join(sandbox, 'data', 'projects', claim.stagingId), { recursive: true, force: true }).catch(() => {});
  }
});

test('#474 B1：失败后再次成功，GET /source 的 replace.error 必须清空', async () => {
  const { id, updatedAt } = await createFixtureProject('fail-then-success');
  // 第一发：不可达 URL → 解析失败，job failed、旧资料保留。
  const first = await sourceReplace.claimSourceReplace(id, { file: null, text: 'http://127.0.0.1:9/unreachable-for-b1', expectedUpdatedAt: updatedAt });
  assert.equal(first.ok, true);
  if (!first.ok) return;
  await sourceReplace.runSourceReplace({
    jobId: first.jobId, projectId: id, stagingId: first.stagingId, previousStatus: first.previousStatus,
    importMode: first.importMode, invalidateStoryboard: first.invalidateStoryboard, stagedFile: first.stagedFile, text: first.text,
  });
  let body = await (await get(sourceRoute, id)).json();
  assert.ok(body.replace.error, '失败后必须展示错误原因');

  // 第二发：合法 md → 成功；旧失败原因不得再被展示。
  const fresh = await db.project.findUniqueOrThrow({ where: { id }, select: { updatedAt: true } });
  const second = await sourceReplace.claimSourceReplace(id, { file: markdownFile(), text: '', expectedUpdatedAt: fresh.updatedAt.toISOString() });
  assert.equal(second.ok, true);
  if (!second.ok) return;
  await sourceReplace.runSourceReplace({
    jobId: second.jobId, projectId: id, stagingId: second.stagingId, previousStatus: second.previousStatus,
    importMode: second.importMode, invalidateStoryboard: second.invalidateStoryboard, stagedFile: second.stagedFile, text: second.text,
  });
  body = await (await get(sourceRoute, id)).json();
  assert.equal(body.replace.inProgress, false);
  assert.equal(body.replace.error, null, 'B1：成功后必须清空上一次失败的 replace.error');
  assert.equal(body.sourceText, NEW_TEXT);
});

test('#474 不存在的项目：影响面与 POST 均 404', async () => {
  const missing = 'pdoesnotexist00000000';
  assert.equal((await get(replaceRoute, missing)).status, 404);
  const form = new FormData();
  form.set('file', markdownFile());
  assert.equal((await replaceRoute.POST(new Request('http://localhost/api', { method: 'POST', body: form }), params(missing))).status, 404);
});

