/**
 * #470 免模型体验项目（后端）测试：示例包完整性、GET 可用性、打开副本的
 * 隔离性/幂等性/零残留、缺件与损坏的零副作用。沙箱 SQLite + 沙箱 data/public，
 * 真实 assets/demo 拷入沙箱后走真实复制链路，不碰真实项目数据。
 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { cp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

type AnyDb = typeof import('../src/lib/db').db;
type DemoRoute = { GET: () => Promise<Response> };
type OpenRoute = { POST: () => Promise<Response> };

let repository = '';
let originalCwd = '';
let originalDatabaseUrl: string | undefined;
let sandbox = '';
let db: AnyDb;
let demoRoute: DemoRoute;
let openRoute: OpenRoute;

before(async () => {
  repository = process.cwd();
  originalCwd = repository;
  originalDatabaseUrl = process.env.DATABASE_URL;
  sandbox = join(repository, 'data', `test-demo-${randomUUID()}`);
  await mkdir(join(sandbox, 'apps', 'web'), { recursive: true });
  await mkdir(join(sandbox, 'assets'), { recursive: true });
  // 真实示例包拷入沙箱（API 的路径基于 cwd 解析，chdir 后自然落在沙箱）。
  await cp(join(repository, 'assets', 'demo'), join(sandbox, 'assets', 'demo'), { recursive: true });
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
  demoRoute = await import('../src/app/api/demo/route');
  openRoute = await import('../src/app/api/demo/open/route');
});

after(async () => {
  await db?.$disconnect().catch(() => {});
  process.chdir(originalCwd);
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalDatabaseUrl;
  await rm(sandbox, { recursive: true, force: true }).catch(() => {});
});

const sandboxRoot = () => join(sandbox);

test('#470 示例包许可登记与零外网', async () => {
  const demo = JSON.parse(await readFile(join(sandbox, 'assets', 'demo', 'demo.json'), 'utf8'));
  assert.equal(demo.schemaVersion, 1);
  assert.equal(demo.sceneCount, 3);
  assert.ok(demo.durationSeconds >= 30 && demo.durationSeconds <= 45, `时长应约 30 秒，实际 ${demo.durationSeconds}`);
  assert.ok(demo.license.images && demo.license.narration && demo.license.registry, '许可登记字段齐全');
  const license = JSON.parse(await readFile(join(sandbox, 'assets', 'demo', 'LICENSE.json'), 'utf8'));
  assert.ok(license.notice && Array.isArray(license.assets) && license.assets.length >= 3, 'LICENSE.json 含逐项素材登记');
  for (const asset of license.assets) assert.ok(asset.license && asset.origin, `素材登记缺 license/origin：${asset.path}`);
  // 零外网：示例包内所有 JSON 不得引用任何外部地址。
  for (const file of ['demo.json', 'LICENSE.json', 'storyboard.json']) {
    const content = await readFile(join(sandbox, 'assets', 'demo', file), 'utf8');
    assert.doesNotMatch(content, /https?:\/\//, `${file} 不得包含外部地址`);
  }
});

test('#470 GET /api/demo：可用性、元数据与渲染组件形状', async () => {
  const response = await demoRoute.GET();
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.available, true);
  assert.deepEqual(body.missing, []);
  assert.equal(body.demo.name, '体验项目');
  assert.equal(body.demo.sceneCount, 3);
  assert.ok(body.demo.durationSeconds >= 30);
  assert.equal(typeof body.render.ok, 'boolean');
  assert.ok(Array.isArray(body.render.missing));
});

test('#470 POST /api/demo/open：全新副本、素材独立、占位全部改写', async () => {
  const beforeCount = await db.project.count();
  const response = await openRoute.POST();
  assert.equal(response.status, 201);
  const body = await response.json();
  assert.equal(body.status, 'awaiting_review');
  assert.equal(body.name, '体验项目');
  const id = body.id;
  assert.ok(id && /^[a-z0-9]+$/.test(id), `项目 id 应为 cuid 形态：${id}`);

  const project = await db.project.findUniqueOrThrow({ where: { id } });
  assert.equal(project.status, 'awaiting_review');
  assert.equal(await db.scene.count({ where: { projectId: id } }), 3, '应写入 3 行场景');
  assert.ok(project.storyboardJson, '副本必须写入分镜');
  assert.ok(!project.storyboardJson.includes('demo-placeholder'), '占位项目段必须全部改写');

  const storyboard = JSON.parse(project.storyboardJson!);
  assert.equal(storyboard.scenes.length, 3);
  assert.equal(storyboard.scenes[0].audioSrc, `audio/${id}-demo-1.wav`, '音频引用按副本 id 独立命名');
  assert.equal(storyboard.scenes[0].visual.src, `projects/${id}/assets/bg-1.png`, '图片引用指向副本资源');

  const dataRoot = join(sandboxRoot(), 'data', 'projects', id);
  const publicRoot = join(sandboxRoot(), 'apps', 'web', 'public', 'projects', id);
  assert.ok(existsSync(join(dataRoot, 'assets', 'bg-1.png')), '数据侧图片已拷贝');
  assert.ok(existsSync(join(publicRoot, 'assets', 'bg-1.png')), '公共侧图片已拷贝');
  assert.ok(existsSync(join(sandboxRoot(), 'apps', 'web', 'public', 'audio', `${id}-demo-1.wav`)), '音频已按副本 id 落公共目录');
  assert.ok(!existsSync(join(dataRoot, 'assets', 'demo-placeholder.png')), '不得留下占位文件名');
  assert.equal(await db.project.count(), beforeCount + 1);
});

test('#470 重复打开：每次全新干净副本，互不覆盖', async () => {
  const first = await db.project.findFirstOrThrow({ orderBy: { createdAt: 'desc' } });
  assert.ok(first.storyboardJson);
  const firstStoryboard = first.storyboardJson;
  const response = await openRoute.POST();
  assert.equal(response.status, 201);
  const second = await response.json();
  assert.notEqual(second.id, first.id, '第二次打开必须是新 ID');

  const firstAfter = await db.project.findUniqueOrThrow({ where: { id: first.id } });
  assert.equal(firstAfter.storyboardJson, firstStoryboard, '首个副本不得被第二次打开改动');
  const secondStoryboard = JSON.parse(firstAfter.storyboardJson!).scenes[0].audioSrc;
  const secondProject = await db.project.findUniqueOrThrow({ where: { id: second.id } });
  const secondJson = JSON.parse(secondProject.storyboardJson!);
  assert.equal(secondJson.scenes[0].audioSrc, `audio/${second.id}-demo-1.wav`);
  assert.notEqual(secondJson.scenes[0].audioSrc, secondStoryboard);
  // 两份音频文件并存（资源引用相互独立）。
  assert.ok(existsSync(join(sandboxRoot(), 'apps', 'web', 'public', 'audio', `${first.id}-demo-1.wav`)));
  assert.ok(existsSync(join(sandboxRoot(), 'apps', 'web', 'public', 'audio', `${second.id}-demo-1.wav`)));
});

test('#470 缺件：GET 如实报缺、POST 422 且零副作用', async () => {
  const missingWav = join(sandbox, 'assets', 'demo', 'audio', 'demo-2.wav');
  const saved = await readFile(missingWav);
  await rm(missingWav);
  try {
    const get = await demoRoute.GET();
    const body = await get.json();
    assert.equal(body.available, false);
    assert.ok(body.missing.includes('assets/demo/audio/demo-2.wav'), `缺件清单应列出 demo-2.wav：${JSON.stringify(body.missing)}`);

    const countBefore = await db.project.count();
    const post = await openRoute.POST();
    assert.equal(post.status, 422);
    const postBody = await post.json();
    assert.equal(postBody.code, 'demo_missing');
    assert.ok(Array.isArray(postBody.missing) && postBody.missing.includes('assets/demo/audio/demo-2.wav'));
    assert.match(postBody.error, /体验项目示例包不可用/, 'error 为可直接展示的中文文案');
    assert.equal(await db.project.count(), countBefore, '缺件时不得创建任何项目');
  } finally {
    await writeFile(missingWav, saved);
  }
});

test('#470 分镜损坏：GET 如实报损坏、POST 422 且零副作用', async () => {
  const storyboardPath = join(sandbox, 'assets', 'demo', 'storyboard.json');
  const saved = await readFile(storyboardPath);
  await writeFile(storyboardPath, '{broken json', 'utf8');
  try {
    const body = await (await demoRoute.GET()).json();
    assert.equal(body.available, false);
    assert.ok(body.missing.includes('assets/demo/storyboard.json'), '损坏的分镜必须计入不可用清单');

    const countBefore = await db.project.count();
    const post = await openRoute.POST();
    assert.equal(post.status, 422);
    assert.equal((await post.json()).code, 'demo_missing');
    assert.equal(await db.project.count(), countBefore, '分镜损坏时不得创建任何项目');
  } finally {
    await writeFile(storyboardPath, saved);
  }
});


