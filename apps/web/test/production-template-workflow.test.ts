import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { StoryboardSchema, templateFromProject } from '@m2v/schema';

// #344 工作流模板：CRUD 新字段、导入导出（敏感过滤/版本兼容）、应用依赖校验与参数覆盖。
// 与 v15-integration 相同的沙箱套路：独立 SQLite、独立 data/ 目录，不碰真实用户数据。
const repo = process.cwd();
const sandbox = resolve(repo, 'data', `test-tpl-${randomUUID()}`);

// tsx 把测试文件按 CJS 转译，顶层 await 不可用：初始化收进懒加载 setup()，每个测试先 await 它。
let db: any;
let saveStoryboard: any;
let readSettings: any;
let saveTemplate: any;
let exportTemplates: any;
let importTemplates: any;
let applyTemplate: any;
let extractTemplate: any;
let ready: Promise<void> | null = null;

function setup(): Promise<void> {
  if (!ready) {
    ready = (async () => {
      await mkdir(join(sandbox, 'apps/web/public/audio'), { recursive: true });
      await mkdir(join(sandbox, 'apps/web/public/projects'), { recursive: true });
      process.env.DATABASE_URL = `file:${join(sandbox, 'test.db').replaceAll('\\', '/')}`;
      const sql = execFileSync(process.execPath, [join(repo, 'apps/web/node_modules/prisma/build/index.js'), 'migrate', 'diff', '--from-empty', '--to-schema-datamodel', join(repo, 'apps/web/prisma/schema.prisma'), '--script'], { env: process.env, encoding: 'utf8' });
      const database = new DatabaseSync(join(sandbox, 'test.db'));
      database.exec(sql);
      database.close();
      process.chdir(join(sandbox, 'apps/web'));
      ({ db } = await import('../src/lib/db'));
      ({ saveStoryboard } = await import('../src/lib/pipeline'));
      ({ GET: readSettings, POST: saveTemplate } = await import('../src/app/api/settings/production-templates/route'));
      ({ GET: exportTemplates } = await import('../src/app/api/settings/production-templates/export/route'));
      ({ POST: importTemplates } = await import('../src/app/api/settings/production-templates/import/route'));
      ({ POST: applyTemplate } = await import('../src/app/api/projects/[id]/production-template/route'));
      ({ POST: extractTemplate } = await import('../src/app/api/projects/[id]/production-template/extract/route'));
    })();
  }
  return ready;
}

const url = (path: string) => `http://localhost${path}`;
const body = async <T = Record<string, any>>(response: Response) => (await response.json()) as T;
const post = (data: unknown) => new Request(url('/'), { method: 'POST', body: JSON.stringify(data) });
const params = (id: string) => ({ params: Promise.resolve({ id }) });
const storeFile = () => resolve(sandbox, 'data', 'settings', 'production-templates.json');

const boardOf = (title: string) => StoryboardSchema.parse({
  title,
  styleId: 'minimal-tech',
  aspectRatio: '16:9',
  scenes: [
    { id: randomUUID(), type: 'title', title: '开场', narration: '第一句旁白。', duration: 4 },
    { id: randomUUID(), type: 'title', title: '正文', narration: '第二句旁白。', duration: 4 },
  ],
});
const base = () => templateFromProject({ board: boardOf('工作流样板'), voiceId: undefined });

let modelFixture = false;
async function installFakeF5Model() {
  const dir = join(sandbox, 'data', 'models', 'f5-tts', 'F5TTS_v1_Base');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'model_1250000.safetensors'), 'FAKE', 'utf8');
  await writeFile(join(dir, 'vocab.txt'), 'yi1\n', 'utf8');
  modelFixture = true;
}

after(async () => {
  if (db) await db.$disconnect();
  process.chdir(repo);
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try { await rm(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); break; } catch { await new Promise(done => setTimeout(done, 300)); }
  }
});

test('CRUD：步骤开关/模型/提示词/模板版本保存回读，非法模型拒绝', async () => {
  await setup();
  const saved = await body<{ template: Record<string, any> }>(await saveTemplate(post({
    ...base(),
    name: '模板A',
    steps: { storyboard: true, voice: false, render: true, export: false },
    model: 'f5',
    prompt: '开头要有钩子',
  })));
  assert.equal(saved.template.templateVersion, 1, '新模板带格式版本');
  assert.deepEqual(saved.template.steps, { source: true, storyboard: true, voice: false, render: true, export: false }, '步骤开关原样落盘（source 默认开，与 #370 五步对齐）');
  assert.equal(saved.template.model, 'f5');
  assert.equal(saved.template.prompt, '开头要有钩子');

  const fetched = await body<{ template: Record<string, any> }>(await readSettings(new Request(url(`/api/settings/production-templates?id=${saved.template.id}`))));
  assert.equal(fetched.template.prompt, '开头要有钩子', '?id= 单取回读一致');
  assert.equal((await readSettings(new Request(url('/api/settings/production-templates?id=nope')))).status, 404);

  const rejected = await saveTemplate(post({ ...base(), name: '坏模型', model: 'gpt' }));
  assert.equal(rejected.status, 400, '模型不在枚举内直接拒绝');
  const listed = await body<{ templates: any[]; max: number }>(await readSettings(new Request(url('/api/settings/production-templates'))));
  assert.equal(listed.max, 30);
  assert.ok(listed.templates.some(item => item.name === '模板A'));
  assert.ok(!listed.templates.some(item => item.name === '坏模型'), '非法模板不落盘');

  const duplicate = await saveTemplate(post({ ...base(), name: '模板A' }));
  assert.equal(duplicate.status, 409, '重名拒绝');
  assert.equal((await body<any>(duplicate)).code, 'duplicate_name', '409 带稳定 code，MCP 不解析中文文案');
});

test('导出深度过滤敏感字段，导入可回灌：重名加副本、版本超前拒绝/跳过', async () => {
  await setup();
  const exported = await exportTemplates(new Request(url('/api/settings/production-templates/export')));
  assert.equal(exported.status, 200);
  const envelope = await body<{ format: string; formatVersion: number; templates: any[] }>(exported);
  assert.equal(envelope.format, 'm2v.production-templates');
  assert.equal(envelope.formatVersion, 1);
  assert.ok(envelope.templates.length >= 1, '缺省导出全部');
  assert.ok(envelope.templates.every(item => item.steps && item.templateVersion === 1), '新字段随导出携带');

  // 手改存储注入密钥：导出必须整键剔除（防御层，模板本体本就不该有）。
  const stored = JSON.parse(await readFile(storeFile(), 'utf8')) as any[];
  stored[0].apiKey = 'sk-should-never-export';
  stored[0].nested = { token: 'tok-secret', keep: 'ok' };
  await writeFile(storeFile(), JSON.stringify(stored), 'utf8');
  const filtered = await body<any>(await exportTemplates(new Request(url('/api/settings/production-templates/export'))));
  const text = JSON.stringify(filtered);
  assert.ok(!text.includes('apiKey') && !text.includes('sk-should-never-export'), 'apiKey 不出现在导出（读取层 schema 剥离 + 导出层过滤双保险）');
  assert.ok(!text.includes('tok-secret'), '嵌套 token 同样不外泄');
  assert.ok(!text.includes('nested'), '手改存储塞入的未知键在读取层即被剥离');

  // 回灌：与已有重名 → 自动加「副本」，部分成功。
  const roundTrip = await body<{ imported: any[]; skipped: any[] }>(await importTemplates(post({
    format: 'm2v.production-templates',
    formatVersion: 1,
    templates: [{ ...filtered.templates[0], id: undefined, isDefault: false }],
  })));
  assert.equal(roundTrip.imported.length, 1);
  assert.match(roundTrip.imported[0].name, /副本/, '重名自动改名不作废');

  const tooNew = await importTemplates(post({ format: 'm2v.production-templates', formatVersion: 2, templates: [] }));
  assert.equal(tooNew.status, 400);
  assert.match((await body<{ error: string }>(tooNew)).error, /过新/);

  const singleTooNew = await body<{ imported: any[]; skipped: any[] }>(await importTemplates(post({
    templates: [{ ...base(), name: '未来模板', templateVersion: 99 }],
  })));
  assert.equal(singleTooNew.imported.length, 0);
  assert.match(singleTooNew.skipped[0].reason, /过新/, '单条版本超前只跳过该条');

  const invalid = await body<{ imported: any[]; skipped: any[] }>(await importTemplates(post({
    templates: [{ ...base(), name: '非法值', speechSpeed: 99 }],
  })));
  assert.equal(invalid.imported.length, 0);
  assert.equal(invalid.skipped.length, 1, '字段非法只跳过该条并给原因');
  assert.ok(invalid.skipped[0].reason.length > 0);

  const garbage = await importTemplates(new Request(url('/'), { method: 'POST', body: '"just a string"' }));
  assert.equal(garbage.status, 400, '非模板结构整包拒绝');
});

test('应用：依赖缺失 422 零副作用，补齐后成功；参数覆盖只作用于本次应用', async () => {
  await setup();
  const projectId = (await db.project.create({ data: { name: '模板应用', sourceText: '正文。'.repeat(20), status: 'awaiting_review' } })).id;
  await saveStoryboard(projectId, boardOf('模板应用'));

  const needModel = await body<{ template: any }>(await saveTemplate(post({ ...base(), name: '依赖模板', model: 'f5' })));
  const before = await db.project.findUniqueOrThrow({ where: { id: projectId } });
  const blocked = await applyTemplate(post({ templateId: needModel.template.id }), params(projectId));
  assert.equal(blocked.status, 422, '缺模型必须拦下');
  const blockedBody = await body<{ error: string; missing: { field: string; message: string }[] }>(blocked);
  assert.equal(blockedBody.missing[0].field, 'model');
  assert.match(blockedBody.missing[0].message, /F5/, '缺项信息说清缺什么');
  const afterBlock = await db.project.findUniqueOrThrow({ where: { id: projectId } });
  assert.equal(afterBlock.revision, before.revision, '缺依赖时一个字都不改');
  assert.equal(afterBlock.storyboardJson, before.storyboardJson);

  await installFakeF5Model();
  const ok = await applyTemplate(post({ templateId: needModel.template.id }), params(projectId));
  assert.equal(ok.status, 200, '补齐模型文件后通过');
  assert.equal((await body<any>(ok)).ok, true);

  const snapshot = JSON.stringify((await body<any>(await readSettings(new Request(url(`/api/settings/production-templates?id=${needModel.template.id}`))))).template);
  const covered = await applyTemplate(post({ templateId: needModel.template.id, overrides: { speechSpeed: 1.5, aspectRatio: '9:16', steps: { render: false }, prompt: '覆盖提示词' } }), params(projectId));
  assert.equal(covered.status, 200, 'steps.* / prompt 覆盖在白名单内');
  const applied = JSON.parse((await db.project.findUniqueOrThrow({ where: { id: projectId } })).storyboardJson!);
  assert.equal(applied.aspectRatio, '9:16', '覆盖值应用到项目');
  assert.ok(applied.scenes.every((scene: any) => scene.speechSpeed === 1.5), '场景语速用覆盖值');
  const after = await body<any>(await readSettings(new Request(url(`/api/settings/production-templates?id=${needModel.template.id}`))));
  assert.equal(JSON.stringify(after.template), snapshot, '覆盖不回写模板，模板零污染');
  assert.equal((await applyTemplate(post({ templateId: needModel.template.id, overrides: { speechSpeed: 99 } }), params(projectId))).status, 400, '越界覆盖直接拒绝');
  const evil = await applyTemplate(post({ templateId: needModel.template.id, overrides: { evilKey: 1 } }), params(projectId));
  assert.equal(evil.status, 400, 'C4：白名单外键必须 400，不许静默剥离');
  assert.match((await body<any>(evil)).error, /不支持字段/, '未知键报中文可读原因');
  assert.equal((await applyTemplate(post({ templateId: needModel.template.id, overrides: { steps: { render: 'yes' } } }), params(projectId))).status, 400, 'steps 覆盖类型非法拒绝');
  // C4：白名单必须拒绝名单外的键（strictObject），不再静默剥离后返回 200。
  assert.equal((await applyTemplate(post({ templateId: needModel.template.id, overrides: { evilKey: 1 } }), params(projectId))).status, 400, '未知覆盖键直接 400');
  // 白名单内的 steps 按位合并不受影响：单键覆盖仍成功，模板其余步骤位保持原值。
  const stepsOnly = await applyTemplate(post({ templateId: needModel.template.id, overrides: { steps: { render: false } } }), params(projectId));
  assert.equal(stepsOnly.status, 200, 'steps 按位合并在白名单内');
  assert.equal((await body<any>(stepsOnly)).ok, true);
  const modelOverride = await applyTemplate(post({ templateId: needModel.template.id, overrides: { model: 'mimo' } }), params(projectId));
  assert.equal(modelOverride.status, 422, 'overrides.model 同样进依赖校验');
  assert.equal((await body<any>(modelOverride)).missing[0].field, 'model');

  const needVoice = await body<{ template: any }>(await saveTemplate(post({ ...base(), name: '声音依赖', voiceId: '已删除的声音' })));
  const voiceBlocked = await applyTemplate(post({ templateId: needVoice.template.id }), params(projectId));
  assert.equal(voiceBlocked.status, 422, '音色目录缺失拦下');
  assert.equal((await body<any>(voiceBlocked)).missing[0].field, 'voiceId');
  assert.equal((await applyTemplate(post({ templateId: needVoice.template.id, applyVoice: false }), params(projectId))).status, 200, '不应用配音时不拦音色缺失');

  const needMimo = await body<{ template: any }>(await saveTemplate(post({ ...base(), name: '在线依赖', model: 'mimo' })));
  const mimoBlocked = await applyTemplate(post({ templateId: needMimo.template.id }), params(projectId));
  assert.equal(mimoBlocked.status, 422, '未配置在线克隆拦下');
  assert.match((await body<any>(mimoBlocked)).missing[0].message, /克隆|MiMo/);
  await mkdir(join(sandbox, 'data', 'settings'), { recursive: true });
  await writeFile(join(sandbox, 'data', 'settings', 'mimo-tts.json'), JSON.stringify({ defaultProvider: 'mimo', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-test-12345678', model: 'mimo-v2.5-tts-voiceclone' }), 'utf8');
  assert.equal((await applyTemplate(post({ templateId: needMimo.template.id }), params(projectId))).status, 200, '补齐在线配置后通过');
});

test('从项目提取与跨项目复用：应用改项目，模板对象逐字节不变', async () => {
  await setup();
  const sourceId = (await db.project.create({ data: { name: '提取来源', sourceText: '正文。'.repeat(20), status: 'awaiting_review' } })).id;
  await saveStoryboard(sourceId, boardOf('提取来源'));
  const extracted = await extractTemplate(post({ name: '从项目提取' }), params(sourceId));
  assert.equal(extracted.status, 201);
  const template = (await body<any>(extracted)).template;
  assert.equal(template.name, '从项目提取');
  assert.equal(template.aspectRatio, '16:9', '比例来自项目分镜');
  assert.equal(template.templateVersion, 1);
  assert.equal((await extractTemplate(post({}), params('missing'))).status, 404);
  const emptyId = (await db.project.create({ data: { name: '没分镜', sourceText: '正文。', status: 'created' } })).id;
  assert.equal((await extractTemplate(post({}), params(emptyId))).status, 409, '没分镜不能提取');

  const targetId = (await db.project.create({ data: { name: '复用目标', sourceText: '正文。'.repeat(20), status: 'awaiting_review' } })).id;
  await saveStoryboard(targetId, boardOf('复用目标'));
  const readOne = () => readSettings(new Request(url(`/api/settings/production-templates?id=${template.id}`)));
  const before = JSON.stringify((await body<any>(await readOne())).template);
  assert.equal((await applyTemplate(post({ templateId: template.id, overrides: { renderPreset: 'draft' } }), params(targetId))).status, 200);
  const afterTemplate = JSON.stringify((await body<any>(await readOne())).template);
  assert.equal(afterTemplate, before, '应用不回写模板，跨项目复用零污染');
  const target = JSON.parse((await db.project.findUniqueOrThrow({ where: { id: targetId } })).storyboardJson!);
  assert.equal(target.title, '复用目标', '只改设置不改项目身份');
});
