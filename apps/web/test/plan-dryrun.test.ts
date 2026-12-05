import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

// #370 DryRun 计划引擎：契约结构、指纹语义、跨实现一致、只读代理与四类 workflow。
// 沙箱套路与 production-template-workflow 相同：独立 SQLite + 独立 data/，不碰真实数据。
const repo = process.cwd();
const sandbox = resolve(repo, 'data', `test-plan-${randomUUID()}`);

let db: any;
let saveStoryboard: any;
let engine: typeof import('../src/lib/plan-engine');
let route: typeof import('../src/app/api/plan/dryrun/route');
let executeRoute: typeof import('../src/app/api/plan/dryrun/execute/route');
let saveProductionTemplate: any;
let ready: Promise<void> | null = null;

function setup(): Promise<void> {
  if (!ready) {
    ready = (async () => {
      await mkdir(join(sandbox, 'apps/web/public/audio'), { recursive: true });
      await mkdir(join(sandbox, 'apps/web/public/projects'), { recursive: true });
      // 沙箱内伪造 F5 模型文件：否则 auto-video/batch 计划恒带 missing_model 阻断错误，execute 无法放行。
      const modelDir = join(sandbox, 'data', 'models', 'f5-tts', 'F5TTS_v1_Base');
      await mkdir(modelDir, { recursive: true });
      await writeFile(join(modelDir, 'model_1250000.safetensors'), 'FAKE', 'utf8');
      await writeFile(join(modelDir, 'vocab.txt'), 'yi1\n', 'utf8');
      process.env.DATABASE_URL = `file:${join(sandbox, 'test.db').replaceAll('\\', '/')}`;
      const sql = execFileSync(process.execPath, [join(repo, 'apps/web/node_modules/prisma/build/index.js'), 'migrate', 'diff', '--from-empty', '--to-schema-datamodel', join(repo, 'apps/web/prisma/schema.prisma'), '--script'], { env: process.env, encoding: 'utf8' });
      const database = new DatabaseSync(join(sandbox, 'test.db'));
      database.exec(sql);
      database.close();
      process.chdir(join(sandbox, 'apps/web'));
      ({ db } = await import('../src/lib/db'));
      ({ saveStoryboard } = await import('../src/lib/pipeline'));
      engine = await import('../src/lib/plan-engine');
      route = await import('../src/app/api/plan/dryrun/route');
      executeRoute = await import('../src/app/api/plan/dryrun/execute/route');
      ({ saveProductionTemplate } = await import('../src/lib/production-templates'));
    })();
  }
  return ready;
}

const NOW = 1_700_000_000_000;
const body = async <T = Record<string, any>>(response: Response) => (await response.json()) as T;
const post = (data: unknown) => new Request('http://localhost/api/plan/dryrun', { method: 'POST', body: JSON.stringify(data) });
const boardOf = (title: string, patch: Record<string, unknown> = {}) => ({
  title,
  styleId: 'minimal-tech',
  aspectRatio: '16:9',
  scenes: [{ id: randomUUID(), type: 'title', title: '开场', narration: '第一句旁白。', duration: 4, ...patch }],
});

after(async () => {
  console.log('[after] start');
  if (db) await db.$disconnect();
  console.log('[after] disconnected');
  process.chdir(repo);
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try { await rm(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); break; } catch { await new Promise(done => setTimeout(done, 300)); }
  }
  console.log('[after] cleaned; handles=', ((process as any)._getActiveHandles?.() ?? []).map((handle: any) => handle?.constructor?.name ?? typeof handle));
});

test('auto-video：五阶段链、契约结构、TTL 10 分钟与指纹格式', async () => {
  await setup();
  const plan = await engine.buildDryRunPlan({ workflow: { kind: 'auto-video' }, inputs: { topic: '量子计算入门' }, now: NOW });
  const shape = engine.assertPlanShape(plan);
  assert.ok(shape.valid, `结构违规：${shape.errors.join('；')}`);
  assert.equal(plan.planContractVersion, '1.0.0');
  assert.deepEqual(plan.steps.map(step => step.id), ['source', 'storyboard', 'voice', 'render', 'export']);
  assert.deepEqual(plan.steps.map(step => step.index), [1, 2, 3, 4, 5]);
  assert.deepEqual(plan.steps.map(step => step.dependsOn), [[], ['source'], ['storyboard'], ['voice'], ['render']], '依赖线性成链');
  assert.equal(Date.parse(plan.expiresAt) - Date.parse(plan.issuedAt), engine.PLAN_TTL_MS, 'TTL 恰为 10 分钟');
  assert.match(plan.fingerprint, /^sha256:[0-9a-f]{64}$/);
  assert.match(plan.stateDigest, /^sha256:[0-9a-f]{64}$/);
  assert.equal(plan.maxCapability, 'execute', '全链最大能力为 execute（静态档）');
  assert.equal(plan.sideEffectFree, true);
  assert.deepEqual(Object.keys(plan.diagnostics).sort(), ['conflicts', 'cycles', 'errors', 'missing', 'warnings']);
  // 无历史样本时估算必须 unknown 而不是假数字（沙箱无 job 记录）。
  const render = plan.steps.find(step => step.id === 'render')!;
  assert.equal(render.estimate.kind, 'unknown');
});

test('指纹语义：时间戳/展示字段不进指纹，执行语义与状态一变即变', async () => {
  await setup();
  const base = await engine.buildDryRunPlan({ workflow: { kind: 'auto-video' }, inputs: { topic: '指纹语义' }, now: NOW });
  const fingerprintOf = (mutate: (plan: any) => void) => {
    const copy = structuredClone(base);
    mutate(copy);
    return engine.planFingerprint(copy);
  };
  // 排除：时间戳、纯展示、诊断（设计稿 §4.1）。
  assert.equal(fingerprintOf(plan => { plan.issuedAt = '2030-01-01T00:00:00.000Z'; plan.expiresAt = '2030-01-01T00:10:00.000Z'; }), base.fingerprint, '时间戳不进指纹');
  assert.equal(fingerprintOf(plan => { plan.steps[0].title = '换个名字'; plan.steps[0].unknown = ['新增未知项']; }), base.fingerprint, '展示字段不进指纹');
  assert.equal(fingerprintOf(plan => { plan.diagnostics.errors.push({ code: 'missing_model', message: 'x' }); }), base.fingerprint, '诊断不进指纹');
  // 纳入：入参、状态摘要、步骤执行语义（含 estimate 与 capability）。
  assert.notEqual(fingerprintOf(plan => { plan.inputs.topic = '改了题目'; }), base.fingerprint, '入参变化必须换指纹');
  assert.notEqual(fingerprintOf(plan => { plan.stateDigest = 'sha256:' + '0'.repeat(64); }), base.fingerprint, '状态摘要变化必须换指纹');
  assert.notEqual(fingerprintOf(plan => { plan.steps[0].action.params.styleId = 'boxed'; }), base.fingerprint, '动作参数变化必须换指纹');
  assert.notEqual(fingerprintOf(plan => { plan.steps[3].estimate = { kind: 'time', ms: 999, basis: 'x' }; }), base.fingerprint, '估算变化必须换指纹');
  assert.notEqual(fingerprintOf(plan => { plan.steps[3].capability = 'delete'; }), base.fingerprint, '能力变化必须换指纹');
});

test('跨实现一致：同一计划经 MCP 侧 planFingerprint 重算必须同值', async () => {
  await setup();
  const plan = await engine.buildDryRunPlan({ workflow: { kind: 'auto-video' }, inputs: { topic: '跨端一致' }, now: NOW });
  let mcp: typeof import('../../mcp/src/dryrun');
  try {
    mcp = await import('../../mcp/src/dryrun');
  } catch (error) {
    assert.fail(`无法加载 apps/mcp/src/dryrun 做交叉校验：${error}`);
  }
  assert.equal(mcp.planFingerprint(plan as never), plan.fingerprint, 'Web 与 MCP 指纹算法必须逐位一致（QA 双端比对的根基）');
  assert.equal(mcp.canonicalJson(plan.inputs), engine.canonicalJson(plan.inputs), 'canonicalJson 规则一致');
});

test('batch：N 条链合并、id 前缀隔离、全局序号连续', async () => {
  await setup();
  const plan = await engine.buildDryRunPlan({
    workflow: { kind: 'batch' },
    inputs: { items: [{ topic: '甲' }, { topic: '乙', aspectRatio: '9:16' }] },
    now: NOW,
  });
  assert.ok(engine.assertPlanShape(plan).valid);
  assert.equal(plan.steps.length, 10, '两条链各 5 步');
  assert.deepEqual(plan.steps.map(step => step.index), Array.from({ length: 10 }, (_, index) => index + 1), '全局序号 1..10');
  assert.equal(plan.steps[0].id, 'b0.source');
  assert.equal(plan.steps[5].id, 'b1.source');
  assert.deepEqual(plan.steps[5].dependsOn, [], '链间互不依赖');
  assert.deepEqual(plan.steps[6].dependsOn, ['b1.source']);
  assert.equal((plan.inputs as any).items[1].aspectRatio, '9:16', '逐项归一化保留');
  assert.equal(plan.maxCapability, 'execute');
});

test('template-apply：依赖缺失进诊断、覆盖冲突进 conflicts、状态摘要随项目 revision 变化', async () => {
  await setup();
  const template = await saveProductionTemplate({
    name: `计划用方案-${randomUUID().slice(0, 8)}`,
    aspectRatio: '16:9',
    subtitles: { preset: 'boxed', position: 'bottom', fontSize: 30 },
    transition: 'fade',
    voiceId: '沙箱里不存在的音色',
  });
  const projectId = (await db.project.create({ data: { name: '计划目标', sourceText: '正文。'.repeat(10), status: 'awaiting_review' } })).id;
  await saveStoryboard(projectId, boardOf('计划目标'));

  const inputs = { templateId: template.id, projectId, overrides: { aspectRatio: '9:16' } };
  const first = await engine.buildDryRunPlan({ workflow: { kind: 'template-apply' }, inputs, now: NOW });
  assert.ok(engine.assertPlanShape(first).valid);
  assert.deepEqual(first.steps.map(step => step.id), ['template-check', 'template-apply']);
  assert.equal(first.maxCapability, 'write', '只含读写步骤 → write 档');
  assert.ok(first.diagnostics.errors.some(item => item.code === 'missing_file'), '音色目录缺失必须成为阻断错误（与 #344 apply 422 同口径）');
  assert.ok(first.diagnostics.missing.files.length > 0, 'missing.files 列出缺什么');
  assert.ok(first.diagnostics.conflicts.some(item => item.code === 'param_conflict'), '覆盖比例与模板冲突要可见');
  assert.equal(first.stateDigest.includes('sha256:'), true);

  // 分镜变更 → revision 变 → stateDigest 变 → 指纹变（这就是 plan_stale 的判定素材）。
  await saveStoryboard(projectId, boardOf('计划目标（改过）'));
  const second = await engine.buildDryRunPlan({ workflow: { kind: 'template-apply' }, inputs, now: NOW });
  assert.notEqual(second.stateDigest, first.stateDigest, '项目 revision 变化必须反映进状态摘要');
  assert.notEqual(second.fingerprint, first.fingerprint, '状态变了旧计划自然失效');
});

test('review-resume：读→批准→恢复三步链，批准与续跑是同一动作的描述', async () => {
  await setup();
  const projectId = (await db.project.create({ data: { name: '审核恢复', sourceText: '正文。', status: 'created' } })).id;
  const plan = await engine.buildDryRunPlan({ workflow: { kind: 'review-resume' }, inputs: { projectId, kind: 'storyboard' }, now: NOW });
  assert.ok(engine.assertPlanShape(plan).valid);
  assert.deepEqual(plan.steps.map(step => step.id), ['review-status', 'review-approve', 'pipeline-resume']);
  assert.deepEqual(plan.steps.map(step => step.dependsOn), [[], ['review-status'], ['review-approve']]);
  assert.equal(plan.steps[1].action.method, 'POST');
  assert.equal((plan.inputs as any).kind, 'storyboard');
  assert.equal(plan.maxCapability, 'execute');
});

test('入参校验：缺主题、空批量、overrides 未知键都在预览期报清楚', async () => {
  await setup();
  await assert.rejects(
    engine.buildDryRunPlan({ workflow: { kind: 'auto-video' }, inputs: {}, now: NOW }),
    /缺少 topic 或 sourceText/,
  );
  await assert.rejects(
    engine.buildDryRunPlan({ workflow: { kind: 'batch' }, inputs: { items: [] }, now: NOW }),
    /至少 1 个 items/,
  );
  const templateId = randomUUID();
  const projectId = randomUUID();
  await assert.rejects(
    engine.buildDryRunPlan({ workflow: { kind: 'template-apply' }, inputs: { templateId, projectId, overrides: { evilKey: 1 } }, now: NOW }),
    /overrides 不支持字段 evilKey/,
    'C4 同口径：未知覆盖键预览期即拒',
  );
  await assert.rejects(
    engine.buildDryRunPlan({ workflow: { kind: 'template-apply' }, inputs: { templateId, projectId, overrides: { steps: { bogus: true } } }, now: NOW }),
    /overrides.steps 不支持字段 bogus/,
  );
  await assert.rejects(
    engine.buildDryRunPlan({ workflow: { kind: 'nope' } as never, inputs: {}, now: NOW }),
    /不支持的 workflow.kind/,
  );
});

test('只读代理：find/count 放行，写方法与 $transaction 调用前即抛', async () => {
  await setup();
  const fake: any = {
    project: {
      findMany: () => [{ id: 'x' }],
      count: () => 2,
      create: () => { throw new Error('不该执行到真实写'); },
      update: () => { throw new Error('不该执行到真实写'); },
    },
    $transaction: () => null,
    $disconnect: () => null,
  };
  const readonly = engine.readonlyDb(fake);
  assert.deepEqual(readonly.project.findMany(), [{ id: 'x' }]);
  assert.equal(readonly.project.count(), 2);
  assert.throws(() => readonly.project.create({ data: {} }), /禁止调用写方法 create/);
  assert.throws(() => readonly.project.update({ where: {} }), /禁止调用写方法 update/);
  assert.throws(() => readonly.$transaction(() => null), /禁止调用 \$transaction/);
});

test('POST /api/plan/dryrun：200 出计划，400/404 拒绝非法与不存在的引用', async () => {
  await setup();
  const ok = await route.POST(post({ workflow: { kind: 'auto-video' }, inputs: { topic: '路由冒烟' } }));
  assert.equal(ok.status, 200);
  const plan = await ok.json();
  assert.ok(engine.assertPlanShape(plan).valid, '路由产出的计划必须过结构校验');

  assert.equal((await route.POST(post({ workflow: { kind: 'nope' } }))).status, 400, '非法 kind');
  assert.equal((await route.POST(post({ workflow: { kind: 'auto-video' }, inputs: {} }))).status, 400, '缺主题');
  assert.equal((await route.POST(new Request('http://localhost/api/plan/dryrun', { method: 'POST', body: 'not-json' }))).status, 400, '非 JSON');
  const ghostProject = await route.POST(post({ workflow: { kind: 'review-resume' }, inputs: { projectId: '不存在的项目' } }));
  assert.equal(ghostProject.status, 404, '不存在的项目不给计划');
  const ghostTemplate = await route.POST(post({ workflow: { kind: 'template-apply' }, inputs: { templateId: '不存在的方案', projectId: 'x' } }));
  assert.equal(ghostTemplate.status, 404, '不存在的模板不给计划');
});

// ── 执行入口 POST /api/plan/dryrun/execute（设计稿 §4.3：执行时重算、单次执行） ──

const execPost = (data: unknown) => new Request('http://localhost/api/plan/dryrun/execute', { method: 'POST', body: JSON.stringify(data) });

test('execute 校验四连：结构无效 400、阻断错误/过期/改参 409 各有稳定 code', async () => {
  await setup();
  const bad = await executeRoute.POST(execPost({ plan: { nope: 1 } }));
  assert.equal(bad.status, 400);
  assert.equal((await body<any>(bad)).code, 'plan_invalid');

  const inputs = { topic: '校验连发', sourceText: '足够长的正文内容'.repeat(8) };
  const blocked = await engine.buildDryRunPlan({ workflow: { kind: 'auto-video' }, inputs });
  blocked.diagnostics.errors.push({ code: 'missing_model', message: '缺模型' });
  const blockedRes = await executeRoute.POST(execPost({ plan: blocked }));
  assert.equal(blockedRes.status, 409);
  assert.equal((await body<any>(blockedRes)).code, 'plan_has_errors');

  const staleByTime = await engine.buildDryRunPlan({ workflow: { kind: 'auto-video' }, inputs });
  staleByTime.expiresAt = new Date(Date.now() - 1000).toISOString();
  const expiredRes = await executeRoute.POST(execPost({ plan: staleByTime }));
  assert.equal(expiredRes.status, 409);
  assert.equal((await body<any>(expiredRes)).code, 'plan_expired');

  const fresh = await engine.buildDryRunPlan({ workflow: { kind: 'auto-video' }, inputs });
  const tampered = structuredClone(fresh);
  tampered.inputs.topic = '预览后被改过的题目';
  const staleRes = await executeRoute.POST(execPost({ plan: tampered }));
  assert.equal(staleRes.status, 409, '预览后改参必须指纹失配拒绝');
  assert.equal((await body<any>(staleRes)).code, 'plan_stale');

  // 篡改被忽略的展示/摘要字段不构成失配——服务端从不信任计划里的眼值，只用同源数据
  // 重算再比对；真正触发 plan_stale 的是「输入变了」（上例）与「执行语义所在的 workflow 变了」。
  const changedKind = structuredClone(fresh);
  changedKind.workflow.kind = 'batch';
  const kindRes = await executeRoute.POST(execPost({ plan: changedKind }));
  assert.equal(kindRes.status, 409, '改 workflow 必须失配');
  assert.equal((await body<any>(kindRes)).code, 'plan_stale');
});

test('execute auto-video/batch：真实建项目，同计划二次执行防重放', async () => {
  await setup();
  const plan = await engine.buildDryRunPlan({ workflow: { kind: 'auto-video' }, inputs: { topic: '执行冒烟', sourceText: '这是一段足够长的正文内容'.repeat(8) } });
  const first = await executeRoute.POST(execPost({ plan }));
  assert.equal(first.status, 202, await first.clone().text());
  const firstBody = await body<any>(first);
  assert.equal(firstBody.ok, true);
  assert.ok(firstBody.execution.projectId, '返回新建项目 id');
  assert.ok(await db.project.findUnique({ where: { id: firstBody.execution.projectId } }), '项目真实落库');

  const replay = await executeRoute.POST(execPost({ plan }));
  assert.equal(replay.status, 409, '同一计划只执行一次');
  assert.equal((await body<any>(replay)).code, 'already_executed');

  const batchPlan = await engine.buildDryRunPlan({
    workflow: { kind: 'batch' },
    inputs: { items: [{ topic: '批次甲', sourceText: '足够长的正文'.repeat(8) }, { topic: '批次乙', sourceText: '足够长的正文'.repeat(8) }] },
  });
  const batchRes = await executeRoute.POST(execPost({ plan: batchPlan }));
  assert.equal(batchRes.status, 201, await batchRes.clone().text());
  assert.equal((await body<any>(batchRes)).execution.projects.length, 2, '批量逐项建项目');
});

test('execute template-apply：状态漂移先 plan_stale，重预览执行真生效，重放防重', async () => {
  await setup();
  const template = await saveProductionTemplate({
    name: `执行用模板-${randomUUID().slice(0, 8)}`,
    aspectRatio: '9:16',
    subtitles: { preset: 'boxed', position: 'bottom', fontSize: 30 },
    transition: 'fade',
  });
  assert.equal(template.aspectRatio, '9:16', '模板本体存的就是 9:16');
  const projectId = (await db.project.create({ data: { name: '执行目标', sourceText: '正文。'.repeat(10), status: 'awaiting_review' } })).id;
  await saveStoryboard(projectId, boardOf('执行目标'));
  const inputs = { templateId: template.id, projectId, overrides: { aspectRatio: '9:16' } };

  // 预览后项目被改动（revision 漂移）→ 执行时重算必须拒绝。
  const previewed = await engine.buildDryRunPlan({ workflow: { kind: 'template-apply' }, inputs });
  await saveStoryboard(projectId, boardOf('执行目标（改过）'));
  const beforeBoard = JSON.parse((await db.project.findUnique({ where: { id: projectId } })).storyboardJson);
  assert.equal(beforeBoard.aspectRatio, '16:9', '执行前项目是 16:9');
  const drifted = await executeRoute.POST(execPost({ plan: previewed }));
  assert.equal(drifted.status, 409, '预览后状态变化必须 plan_stale');
  assert.equal((await body<any>(drifted)).code, 'plan_stale');

  // 重新预览 → 执行真实生效（模板9:16 写进项目分镜）。
  const fresh = await engine.buildDryRunPlan({ workflow: { kind: 'template-apply' }, inputs });
  const executed = await executeRoute.POST(execPost({ plan: fresh }));
  assert.equal(executed.status, 200, await executed.clone().text());
  const payload = await body<any>(executed);
  assert.equal(payload.ok, true, JSON.stringify(payload));
  const project = await db.project.findUnique({ where: { id: projectId } });
  assert.equal(JSON.parse(project.storyboardJson).aspectRatio, '9:16', `应用真实写入项目；execution=${JSON.stringify(payload.execution)}`);

  const replay = await executeRoute.POST(execPost({ plan: fresh }));
  assert.equal(replay.status, 409);
  assert.equal((await body<any>(replay)).code, 'already_executed', '执行成功后的重放报 already_executed 而非被自身副作用误判');
});

test('对照定性：纯模板（无 overrides）直连应用写回比例——疑点归因', async () => {
  await setup();
  const template = await saveProductionTemplate({
    name: `纯模板-${randomUUID().slice(0, 8)}`,
    aspectRatio: '9:16',
    subtitles: { preset: 'boxed', position: 'bottom', fontSize: 30 },
    transition: 'fade',
  });
  const projectId = (await db.project.create({ data: { name: '纯模板目标', sourceText: '正文。'.repeat(10), status: 'awaiting_review' } })).id;
  await saveStoryboard(projectId, boardOf('纯模板目标'));
  const before = JSON.parse((await db.project.findUnique({ where: { id: projectId } })).storyboardJson);
  assert.equal(before.aspectRatio, '16:9', '起点 16:9');
  const applyRoute = await import('../src/app/api/projects/[id]/production-template/route');
  const direct = await applyRoute.POST(
    new Request(`http://localhost/api/projects/${projectId}/production-template`, { method: 'POST', body: JSON.stringify({ templateId: template.id }) }),
    { params: Promise.resolve({ id: projectId }) },
  );
  const payload = await direct.json();
  const row = await db.project.findUnique({ where: { id: projectId } });
  const after = JSON.parse(row.storyboardJson);
  assert.equal(after.aspectRatio, '9:16', `直连纯模板写回；status=${direct.status} body=${JSON.stringify(payload)} 模板=${template.aspectRatio} 列aspectRatio=${row.aspectRatio} JSON=${after.aspectRatio} revision=${row.revision}`);
});
