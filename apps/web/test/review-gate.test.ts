/**
 * #342 协同审核节点（后端）测试：沙箱 SQLite + 沙箱 review.json。
 * 覆盖：开关严格校验、挂起开闸、批准/拒绝/修改并继续、重复批准 409、并发恰一、
 * 挂起任务状态迁移（paused→running/failed）、重启持久化、审计脱敏（不存正文）、
 * 路由 400/404/409 语义与续跑接线源码契约。
 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

type AnyDb = typeof import('../src/lib/db').db;
type ReviewRoute = {
  GET: (request: Request, context: { params: Promise<{ id: string }> }) => Promise<Response>;
  POST: (request: Request, context: { params: Promise<{ id: string }> }) => Promise<Response>;
};
type ConfigRoute = {
  GET: (request: Request, context: { params: Promise<{ id: string }> }) => Promise<Response>;
  PUT: (request: Request, context: { params: Promise<{ id: string }> }) => Promise<Response>;
};

let repository = '';
let originalCwd = '';
let originalDatabaseUrl: string | undefined;
let sandbox = '';
let db: AnyDb;
let reviewGate: typeof import('../src/lib/review-gate');
let reviewRoute: ReviewRoute;
let configRoute: ConfigRoute;

const params = (id: string) => ({ params: Promise.resolve({ id }) });
const getReview = (id: string) => reviewRoute.GET(new Request('http://localhost/api'), params(id));
const postReview = (id: string, body: unknown) =>
  reviewRoute.POST(new Request('http://localhost/api', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }), params(id));
const putNodes = (id: string, nodes: unknown) =>
  configRoute.PUT(new Request('http://localhost/api', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ nodes }) }), params(id));

before(async () => {
  repository = process.cwd();
  originalCwd = repository;
  originalDatabaseUrl = process.env.DATABASE_URL;
  sandbox = join(repository, 'data', `test-review-gate-${randomUUID()}`);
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
  reviewGate = await import('../src/lib/review-gate');
  reviewRoute = await import('../src/app/api/projects/[id]/review/route');
  configRoute = await import('../src/app/api/projects/[id]/review/config/route');
});

after(async () => {
  await db?.$disconnect().catch(() => {});
  process.chdir(originalCwd);
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalDatabaseUrl;
  await rm(sandbox, { recursive: true, force: true }).catch(() => {});
});

async function createProject(label: string, sourceText = '默认测试正文，长度超过三十个字符以通过校验。'): Promise<string> {
  const project = await db.project.create({
    data: { name: `审核测试-${label}`, sourceText, status: 'awaiting_review', styleId: 'minimal-tech', importMode: 'rebuild' },
  });
  await mkdir(join(sandbox, 'data', 'projects', project.id), { recursive: true });
  return project.id;
}

async function seedPausedStoryboardJob(projectId: string): Promise<string> {
  const job = await db.job.create({
    data: {
      projectId,
      kind: 'storyboard',
      status: 'paused',
      stage: 'analyzing',
      progress: JSON.stringify({ reason: reviewGate.REVIEW_GATE_REASON, kind: 'storyboard', since: new Date().toISOString() }),
    },
  });
  return job.id;
}

const reviewFile = (projectId: string) => join(sandbox, 'data', 'projects', projectId, 'review.json');

test('#342 默认无待审、开关默认全关（不改变既有流程）', async () => {
  const id = await createProject('default');
  const state = await (await getReview(id)).json();
  assert.equal(state.status, 'none');
  const config = await (await configRoute.GET(new Request('http://localhost/api'), params(id))).json();
  assert.deepEqual(config.nodes, { script: false, storyboard: false, assets: false, final: false });
});

test('#342 节点开关严格校验：未知节点/非布尔一律 400', async () => {
  const id = await createProject('config');
  const unknown = await putNodes(id, { evil: true });
  assert.equal(unknown.status, 400);
  assert.match((await unknown.json()).error, /未知审核节点/);
  const notBoolean = await putNodes(id, { storyboard: 'yes' });
  assert.equal(notBoolean.status, 400);
  const ok = await putNodes(id, { storyboard: true });
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).nodes.storyboard, true);
});

test('#342 挂起开闸：开关关→放行；开→pending 且链式不被覆盖', async () => {
  const id = await createProject('gate');
  const off = await reviewGate.openReviewGate(id, 'storyboard', '测试原因');
  assert.equal(off.hang, false);
  assert.equal((await (await getReview(id)).json()).status, 'none');

  await putNodes(id, { storyboard: true, assets: true });
  const on = await reviewGate.openReviewGate(id, 'storyboard', '分镜生成前等待人工审核');
  assert.equal(on.hang, true);
  const awaiting = await (await getReview(id)).json();
  assert.equal(awaiting.status, 'awaiting');
  assert.equal(awaiting.kind, 'storyboard');
  assert.ok(awaiting.requestedAt, '待审必须带 requestedAt');
  assert.match(awaiting.reason ?? '', /分镜生成前/);

  // 链式：另一节点的开闸不覆盖已有 pending（先审完前一个）。
  const chained = await reviewGate.openReviewGate(id, 'assets', '语音生成前等待人工审核');
  assert.equal(chained.hang, true);
  assert.equal(chained.state.kind, 'storyboard', '已有 pending 时不得被新节点覆盖');
});

test('#342 路由语义：404/400/409 与批准→重复批准', async () => {
  const id = await createProject('route');
  assert.equal((await getReview('pmissing0000000000000')).status, 404);
  assert.equal((await postReview(id, { action: 'force' })).status, 400);
  const notAwaiting = await postReview(id, { action: 'approve' });
  assert.equal(notAwaiting.status, 409);
  assert.equal((await notAwaiting.json()).code, 'not_awaiting');

  await putNodes(id, { final: true });
  await reviewGate.openReviewGate(id, 'final', '渲染成片前等待人工审核');
  const approve = await postReview(id, { action: 'approve', note: '  通过  ' });
  assert.equal(approve.status, 200);
  const approvedBody = await approve.json();
  assert.equal(approvedBody.ok, true);
  assert.equal(approvedBody.status, 'approved');
  assert.equal(approvedBody.record.action, 'approve');
  assert.equal(approvedBody.record.actor, 'local-user', '批准响应的 record 带 actor');
  assert.equal(approvedBody.record.note, '通过', 'note 去空白');

  const again = await postReview(id, { action: 'approve' });
  assert.equal(again.status, 409);
  assert.equal((await again.json()).code, 'already_reviewed');
  const afterState = await (await getReview(id)).json();
  assert.equal(afterState.status, 'approved');
  assert.equal(afterState.record.action, 'approve');
});

test('#342 挂起任务联动：批准→paused→running 且返回续跑信息；拒绝→failed', async () => {
  const id = await createProject('job-link');
  await putNodes(id, { storyboard: true });
  await reviewGate.openReviewGate(id, 'storyboard', '分镜生成前等待人工审核');
  const jobId = await seedPausedStoryboardJob(id);

  const approved = await reviewGate.resolveReview(id, 'approve');
  assert.equal(approved.ok, true);
  if (approved.ok) {
    assert.deepEqual(approved.resumedJob, { kind: 'storyboard', stage: 'analyzing' }, '批准必须带回续跑信息（后端触发继续）');
  }
  const runningJob = await db.job.findUniqueOrThrow({ where: { id: jobId } });
  assert.equal(runningJob.status, 'running', '批准=paused→running（与 resume 路由同一 CAS）');

  // 第二轮：重新挂起后拒绝 → 任务终态 failed，记录 rejected。
  await reviewGate.openReviewGate(id, 'storyboard', '分镜生成前等待人工审核');
  const rejectedJob = await seedPausedStoryboardJob(id);
  const rejected = await reviewGate.resolveReview(id, 'reject');
  assert.equal(rejected.ok, true);
  const failedJob = await db.job.findUniqueOrThrow({ where: { id: rejectedJob } });
  assert.equal(failedJob.status, 'failed');
  assert.match(failedJob.error ?? '', /人工审核拒绝/);
  assert.equal((await (await getReview(id)).json()).status, 'rejected');
});

test('#342 修改并继续：status=approved 且 record.action=modify（真相在 record）', async () => {
  const id = await createProject('modify');
  await putNodes(id, { assets: true });
  await reviewGate.openReviewGate(id, 'assets', '语音生成前等待人工审核');
  const result = await postReview(id, { action: 'modify', note: '已替换第二段旁白' });
  assert.equal(result.status, 200);
  const body = await result.json();
  assert.equal(body.status, 'approved', 'modify 后横幅按 approved 隐藏');
  assert.equal(body.record.action, 'modify');
  const state = await (await getReview(id)).json();
  assert.equal(state.status, 'approved');
  assert.equal(state.record.note, '已替换第二段旁白');
});

test('#342 审计脱敏：记录不含项目正文/旁白，note 截断剥控制符', async () => {
  const marker = 'SECRET_SOURCE_MARKER_987654';
  const id = await createProject('redact', `${marker} 这是不能进审核记录的项目正文，长度超过三十个字符。`);
  await putNodes(id, { storyboard: true });
  await reviewGate.openReviewGate(id, 'storyboard', '分镜生成前等待人工审核');
  const longNote = `${'审'.repeat(300)}\u0007尾部`;
  const result = await postReview(id, { action: 'approve', note: longNote });
  assert.equal(result.status, 200);

  const raw = readFileSync(reviewFile(id), 'utf8');
  assert.ok(!raw.includes(marker), 'review.json 绝不落项目正文');
  assert.ok(!raw.includes('这是不能进审核记录的项目正文'), 'review.json 绝不落旁白/正文片段');
  const store = JSON.parse(raw);
  const record = store.history[store.history.length - 1];
  assert.deepEqual(Object.keys(record).sort(), ['action', 'actor', 'at', 'kind', 'note'], '记录只允许 kind/action/actor/at/note 五个字段');
  assert.equal(record.actor, 'local-user', '「谁」=单用户本机操作者（PM 裁决 B+）');
  assert.ok([...record.note].length <= 200, 'note 截断 200 字');
  assert.ok(!record.note.includes('\u0007'), '控制符被剥离');
});

test('#342 并发双批：同一待审并发两次 resolve 恰好一个成功', async () => {
  const id = await createProject('race');
  await putNodes(id, { final: true });
  await reviewGate.openReviewGate(id, 'final', '渲染成片前等待人工审核');
  const [first, second] = await Promise.all([
    reviewGate.resolveReview(id, 'approve'),
    reviewGate.resolveReview(id, 'reject'),
  ]);
  const oks = [first, second].filter(result => result.ok);
  const failures = [first, second].filter(result => !result.ok);
  assert.equal(oks.length, 1, '并发双批恰一个成功');
  assert.equal(failures.length, 1);
  if (!failures[0].ok) assert.equal(failures[0].code, 'already_reviewed');
  const state = await (await getReview(id)).json();
  assert.equal(state.status, 'approved');
  assert.equal(await db.job.count({ where: { projectId: id } }), 0, '无挂起任务时不产生任务副作用');
});

test('#342 重启持久化：状态落文件，重读一致；损坏文件留证不覆盖', async () => {
  const id = await createProject('persist');
  await putNodes(id, { script: true });
  await reviewGate.openReviewGate(id, 'script', '文案节点等待人工审核');
  const before = await (await getReview(id)).json();
  // 重启等价：全新读取（不带内存态）。
  const reopened = reviewGate.deriveReviewState(await reviewGate.readReviewStore(id));
  assert.deepEqual(reopened, before);

  // 损坏：改名留证 + 返回默认，不静默覆盖原文件内容。
  const file = reviewFile(id);
  await writeFile(file, '{broken', 'utf8');
  const recovered = await reviewGate.readReviewStore(id);
  assert.equal(recovered.pending, null);
  assert.equal(recovered.nodes.script, false);
  const evidence = readdirSync(dirname(file)).filter(name => name.includes('.corrupt-'));
  assert.equal(evidence.length, 1, '损坏文件必须改名留证');
  assert.equal(readFileSync(join(dirname(file), evidence[0]), 'utf8'), '{broken');
});

test('#342 源码契约：批准续跑接线在路由内（after + processProject）', async () => {
  const routeSource = readFileSync(join(repository, 'apps/web/src/app/api/projects/[id]/review/route.ts'), 'utf8');
  assert.match(routeSource, /after\(\(\) => processProject\(id, stage\)\)/, '批准后必须由后端原子续跑分镜任务');
  assert.match(routeSource, /resumedJob\?\.kind === 'storyboard'/);
  const gateSource = readFileSync(join(repository, 'apps/web/src/lib/review-gate.ts'), 'utf8');
  const codeOnly = gateSource.split('\n').filter(line => !/^\s*(\/\/|\*|\/\*)/.test(line)).join('\n');
  assert.ok(!codeOnly.includes('sourceText'), 'review-gate 代码体不得读取/写入项目正文');
});

test('#342 启动点拦截 checkReviewBlock + 四节点开闸/拦截接线契约', async () => {
  const id = await createProject('block');
  const off = await reviewGate.checkReviewBlock(id);
  assert.equal(off.hang, false, '无 pending 放行');
  await putNodes(id, { assets: true });
  await reviewGate.openReviewGate(id, 'assets', '语音生成完成，素材待人工审核');
  const on = await reviewGate.checkReviewBlock(id);
  assert.equal(on.hang, true, '有 pending 拦住下游');
  assert.equal(on.state.kind, 'assets');

  const read = (rel: string) => readFileSync(join(repository, rel), 'utf8');
  // 四个启动点（只读链式拦截）
  assert.match(read('apps/web/src/lib/pipeline.ts'), /checkReviewBlock\(projectId\)/, '分镜启动点拦截');
  assert.match(read('apps/web/src/app/api/projects/[id]/voice/generate/route.ts'), /checkReviewBlock\(id\)/, '语音启动点拦截');
  assert.match(read('apps/web/src/app/api/projects/[id]/render/route.ts'), /checkReviewBlock\(id\)/, '渲染启动点拦截');
  assert.match(read('apps/web/src/app/api/projects/[id]/delivery/route.ts'), /checkReviewBlock\(id\)/, '交付启动点拦截');
  // 四个完成点（PM 裁决位置：源解析/分镜生成/语音生成/渲染完成）
  assert.match(read('apps/web/src/lib/pipeline.ts'), /openReviewGate\(projectId, 'script'/, '源解析完成开 script');
  assert.match(read('apps/web/src/lib/pipeline.ts'), /openReviewGate\(projectId, 'storyboard'/, '分镜生成完成开 storyboard');
  assert.match(read('apps/web/src/app/api/projects/[id]/voice/generate/route.ts'), /openReviewGate\(id, 'assets'/, '语音生成完成开 assets');
  assert.match(read('apps/worker/src/index.ts'), /openReviewGate\(projectId, 'final'/, '渲染完成开 final');
  // 分镜启动点只读不写（开闸只在完成点）
  const pipelineCode = read('apps/web/src/lib/pipeline.ts').split('\n').filter(line => !/^\s*(\/\/|\*)/.test(line)).join('\n');
  assert.ok(!/openReviewGate\(projectId, 'storyboard', '分镜生成前/.test(pipelineCode), '分镜启动点不得自行开闸');
});
