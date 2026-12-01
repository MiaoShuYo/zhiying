/**
 * #339 异步任务管理：状态机、暂停/恢复/取消 REST、恢复耦合、重启后可查。
 *
 * 纯矩阵用例先跑；需要 DB 的路由/恢复用例在临时 SQLite 上跑（不碰开发库），
 * 做法与 apps/web/test/v12-integration.ts 一致。
 */

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  ACTIVE_JOB_STATUSES,
  COMPLETION_WRITABLE_STATUSES,
  InvalidTransitionError,
  JOB_STATUSES,
  TERMINAL_JOB_STATUSES,
  assertTransition,
  canTransition,
  canWriteCompletion,
  isActiveJobStatus,
  isPausableKind,
  isStaleEligibleStatus,
  jobCapabilities,
  jobSummary,
  jobStatusLabel,
  parseJobProgress,
  pauseUnsupportedMessage,
  type JobStatus,
} from '../src/lib/task-state';

/** Frozen transition table from doc/V1.9.3_issues.md §2.3. */
const CONTRACT_TRANSITIONS: Record<JobStatus, JobStatus[]> = {
  queued: ['running', 'cancelled', 'failed'],
  running: ['pausing', 'cancelling', 'completed', 'failed'],
  // #339 修复：对齐阶段（最后一个安全点之后）收到暂停 → 工作已完成，直接收口 completed。
  pausing: ['paused', 'completed', 'failed'],
  paused: ['running', 'cancelling', 'failed'],
  cancelling: ['cancelled', 'failed'],
  cancelled: [],
  completed: [],
  failed: [],
};

test('status list and transition matrix match the frozen contract (all 64 pairs)', () => {
  assert.deepEqual([...JOB_STATUSES], ['queued', 'running', 'pausing', 'paused', 'cancelling', 'cancelled', 'completed', 'failed']);
  for (const from of JOB_STATUSES) {
    for (const to of JOB_STATUSES) {
      const expected = CONTRACT_TRANSITIONS[from].includes(to);
      assert.equal(canTransition(from, to), expected, `${from} -> ${to}`);
    }
  }
  // Unknown status strings are never a legal endpoint.
  assert.equal(canTransition('running', 'pausing2'), false);
  assert.equal(canTransition('nonsense', 'running'), false);
  assert.equal(canTransition('', ''), false);
});

test('assertTransition throws the coded error only for illegal pairs', () => {
  assert.doesNotThrow(() => assertTransition('running', 'pausing'));
  assert.doesNotThrow(() => assertTransition('paused', 'running'));
  // #339 修复：最后一个安全点之后（对齐阶段）收到暂停 → 工作已完成，直接完成。
  assert.doesNotThrow(() => assertTransition('pausing', 'completed'));
  assert.throws(() => assertTransition('completed', 'running'), (error: unknown) => {
    assert.ok(error instanceof InvalidTransitionError);
    assert.equal(error.code, 'invalid_transition');
    assert.match(error.message, /已完成/);
    assert.match(error.message, /执行中/);
    assert.equal(error.name, 'InvalidTransitionError');
    return true;
  });
  assert.throws(() => assertTransition('queued', 'pausing'), InvalidTransitionError);
});

test('capabilities: pause matrix, resume and cancel follow the state machine', () => {
  for (const kind of ['render', 'tts']) {
    assert.deepEqual(jobCapabilities('running', kind), { canPause: true, canResume: false, canCancel: true }, `${kind} running`);
    assert.deepEqual(jobCapabilities('paused', kind), { canPause: false, canResume: true, canCancel: true }, `${kind} paused`);
    assert.deepEqual(jobCapabilities('pausing', kind), { canPause: false, canResume: false, canCancel: false }, `${kind} pausing`);
  }
  // storyboard 不支持暂停（409 pause_not_supported）
  assert.deepEqual(jobCapabilities('running', 'storyboard'), { canPause: false, canResume: false, canCancel: true });
  assert.equal(jobCapabilities('paused', 'storyboard').canResume, false);
  // queued 只能取消；终态什么都不行
  assert.deepEqual(jobCapabilities('queued', 'render'), { canPause: false, canResume: false, canCancel: true });
  for (const status of ['cancelling', 'cancelled', 'completed', 'failed']) {
    assert.deepEqual(jobCapabilities(status, 'render'), { canPause: false, canResume: false, canCancel: false }, status);
  }
  assert.equal(pauseUnsupportedMessage('storyboard').includes('不支持'), true);
  assert.match(pauseUnsupportedMessage('storyboard'), /取消/);
});

test('active/terminal status helpers and progress parsing', () => {
  assert.deepEqual([...ACTIVE_JOB_STATUSES], ['queued', 'running', 'pausing', 'paused', 'cancelling']);
  assert.deepEqual([...TERMINAL_JOB_STATUSES], ['cancelled', 'completed', 'failed']);
  for (const status of ACTIVE_JOB_STATUSES) assert.equal(isActiveJobStatus(status), true);
  for (const status of TERMINAL_JOB_STATUSES) assert.equal(isActiveJobStatus(status), false);
  assert.equal(isActiveJobStatus('unknown'), false);
  // 只有 queued/running/cancelling 可能被 stale 清扫；pausing/paused 是等待中的活动态
  assert.deepEqual(['queued', 'running', 'cancelling'].map(isStaleEligibleStatus), [true, true, true]);
  assert.deepEqual(['pausing', 'paused', 'completed', 'failed', 'cancelled'].map(isStaleEligibleStatus), [false, false, false, false, false]);
  assert.equal(isStaleEligibleStatus('unknown'), false);
  assert.equal(isPausableKind('render') && isPausableKind('tts'), true);
  assert.equal(isPausableKind('storyboard') || isPausableKind(undefined), false);

  assert.equal(parseJobProgress(null), null);
  assert.equal(parseJobProgress('not-json'), null);
  assert.equal(parseJobProgress('[]'), null);
  assert.deepEqual(parseJobProgress(JSON.stringify({ percent: 40, pausedAt: 't' })), { percent: 40, pausedAt: 't' });
  assert.deepEqual(
    jobSummary({ id: 'j1', kind: 'render', status: 'paused', stage: 'rendering', progress: JSON.stringify({ percent: 40 }) }),
    { id: 'j1', kind: 'render', status: 'paused', stage: 'rendering', progress: { percent: 40 } },
  );
  assert.deepEqual(jobSummary({ id: 'j1', kind: 'tts', status: 'running', stage: 'generating_audio', progress: null }).progress, null);
  assert.equal(jobStatusLabel('paused'), '已暂停');
});

// --- DB 用例：临时 SQLite + 真实路由 / 恢复函数 --------------------------------

type AnyDb = typeof import('../src/lib/db').db;
type Route = { POST: (request: Request, context: { params: Promise<{ id: string }> }) => Promise<Response> };

let repository = '';
let sandbox = '';
let originalDatabaseUrl: string | undefined;
let originalCwd = '';
let db: AnyDb;
let pauseRoute: Route;
let resumeRoute: Route;
let cancelRoute: Route;
let tasksRoute: { GET: (request: Request) => Promise<Response> };

before(async () => {
  repository = process.cwd();
  originalCwd = repository;
  originalDatabaseUrl = process.env.DATABASE_URL;
  sandbox = resolve(repository, 'data', `test-task-state-${randomUUID()}`);
  await mkdir(join(sandbox, 'apps/web'), { recursive: true });
  process.env.DATABASE_URL = `file:${join(sandbox, 'test.db').replaceAll('\\', '/')}`;
  const sql = execFileSync(
    process.execPath,
    [join(repository, 'apps/web/node_modules/prisma/build/index.js'), 'migrate', 'diff', '--from-empty', '--to-schema-datamodel', join(repository, 'apps/web/prisma/schema.prisma'), '--script'],
    { env: process.env, encoding: 'utf8' },
  );
  const database = new DatabaseSync(join(sandbox, 'test.db'));
  database.exec(sql);
  database.close();
  process.chdir(join(sandbox, 'apps/web'));
  db = (await import('../src/lib/db')).db;
  pauseRoute = await import('../src/app/api/jobs/[id]/pause/route');
  resumeRoute = await import('../src/app/api/jobs/[id]/resume/route');
  cancelRoute = await import('../src/app/api/jobs/[id]/cancel/route');
  tasksRoute = await import('../src/app/api/tasks/route');
});

after(async () => {
  await db?.$disconnect().catch(() => {});
  process.chdir(originalCwd);
  if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = originalDatabaseUrl;
  await rm(sandbox, { recursive: true, force: true }).catch(() => {});
});

const params = (id: string) => ({ params: Promise.resolve({ id }) });
const post = (route: Route, id: string) => route.POST(new Request('http://localhost/api', { method: 'POST' }), params(id));

async function seed(kind: string, status: string, options: { projectStatus?: string; progress?: Record<string, unknown> } = {}) {
  const project = await db.project.create({
    data: {
      name: `任务 ${randomUUID().slice(0, 8)}`,
      sourceText: '这是一段用于任务状态测试的旁白文本，长度足够。',
      status: options.projectStatus ?? 'awaiting_review',
    },
  });
  const job = await db.job.create({
    data: {
      projectId: project.id,
      kind,
      status,
      stage: status === 'running' ? (kind === 'render' ? 'rendering' : 'generating_audio') : 'created',
      ...(options.progress ? { progress: JSON.stringify(options.progress) } : {}),
    },
  });
  return { project, job };
}

test('pause endpoint: running → pausing, duplicate pause rejected with invalid_transition', async () => {
  const { job } = await seed('render', 'running');
  const first = await post(pauseRoute, job.id);
  assert.equal(first.status, 200);
  const firstBody = await first.json() as { ok: boolean; job: { id: string; status: string; kind: string; progress: unknown } };
  assert.equal(firstBody.ok, true);
  assert.equal(firstBody.job.status, 'pausing');
  assert.equal(firstBody.job.kind, 'render');
  assert.equal((await db.job.findUniqueOrThrow({ where: { id: job.id } })).status, 'pausing');

  const second = await post(pauseRoute, job.id);
  assert.equal(second.status, 409);
  const secondBody = await second.json() as { ok: boolean; code: string };
  assert.equal(secondBody.ok, false);
  assert.equal(secondBody.code, 'invalid_transition');
});

test('pause endpoint: storyboard returns pause_not_supported with a readable reason', async () => {
  const { job } = await seed('storyboard', 'running', { projectStatus: 'storyboarding' });
  const response = await post(pauseRoute, job.id);
  assert.equal(response.status, 409);
  const body = await response.json() as { ok: boolean; code: string; error: string };
  assert.equal(body.code, 'pause_not_supported');
  assert.match(body.error, /不支持暂停/);
  assert.equal((await db.job.findUniqueOrThrow({ where: { id: job.id } })).status, 'running');
});

test('resume endpoint: paused → running; other statuses are rejected', async () => {
  const { job } = await seed('tts', 'paused', { projectStatus: 'generating_audio', progress: { completedScenes: 2, totalScenes: 5, percent: 36 } });
  const resumed = await post(resumeRoute, job.id);
  assert.equal(resumed.status, 200);
  const body = await resumed.json() as { ok: boolean; job: { status: string; progress: { completedScenes: number } | null } };
  assert.equal(body.job.status, 'running');
  assert.equal(body.job.progress?.completedScenes, 2, '恢复时保留进度快照');
  assert.equal((await post(resumeRoute, job.id)).status, 409, 'running 不能再次 resume');

  const finished = await seed('render', 'completed');
  assert.equal((await post(resumeRoute, finished.job.id)).status, 409);
});

test('cancel endpoint uses the state machine (queued/running/paused only)', async () => {
  const queued = await seed('render', 'queued');
  const cancelled = await post(cancelRoute, queued.job.id);
  assert.equal(cancelled.status, 200);
  const cancelledJob = await db.job.findUniqueOrThrow({ where: { id: queued.job.id } });
  assert.equal(cancelledJob.status, 'cancelled');
  assert.equal(cancelledJob.stage, 'cancelled');

  const running = await seed('render', 'running');
  const stopping = await post(cancelRoute, running.job.id);
  assert.equal(stopping.status, 200);
  assert.equal((await db.job.findUniqueOrThrow({ where: { id: running.job.id } })).status, 'cancelling');

  const paused = await seed('render', 'paused');
  assert.equal((await post(cancelRoute, paused.job.id)).status, 200);
  assert.equal((await db.job.findUniqueOrThrow({ where: { id: paused.job.id } })).status, 'cancelling');

  const completed = await seed('render', 'completed');
  const rejected = await post(cancelRoute, completed.job.id);
  assert.equal(rejected.status, 409);
  assert.equal(((await rejected.json()) as { code: string }).code, 'invalid_transition');

  const pausing = await seed('render', 'pausing');
  assert.equal((await post(cancelRoute, pausing.job.id)).status, 409, 'pausing 必须先落 paused');
});

test('/api/tasks exposes canPause/canResume/canCancel and counts paused jobs as active', async () => {
  const runningRender = await seed('render', 'running');
  const pausedTts = await seed('tts', 'paused', { projectStatus: 'generating_audio' });
  const completedStoryboard = await seed('storyboard', 'completed');
  const response = await tasksRoute.GET(new Request('http://localhost/api/tasks?limit=100'));
  assert.equal(response.status, 200);
  const body = await response.json() as { tasks: Array<{ id: string; status: string; canPause: boolean; canResume: boolean; canCancel: boolean }>; active: number };
  const byId = new Map(body.tasks.map(task => [task.id, task]));
  const running = byId.get(runningRender.job.id)!;
  assert.deepEqual([running.canPause, running.canResume, running.canCancel], [true, false, true]);
  const paused = byId.get(pausedTts.job.id)!;
  assert.deepEqual([paused.canPause, paused.canResume, paused.canCancel], [false, true, true]);
  const storyboard = byId.get(completedStoryboard.job.id)!;
  // storyboard 即使运行也不支持暂停；完成态三项全 false
  assert.deepEqual([storyboard.canPause, storyboard.canResume, storyboard.canCancel], [false, false, false]);
  assert.ok(body.active >= 2, 'running + paused 都必须计入 active');
});

test('recovery treats pausing/paused as active: paused render is not failed, project not released', async () => {
  const { recoverInterruptedRenderJobs } = await import('../src/lib/render-recovery');
  const { recoverStuckProjects } = await import('../src/lib/project-recovery');
  const { project, job } = await seed('render', 'paused', { projectStatus: 'rendering' });

  const render = await recoverInterruptedRenderJobs();
  assert.equal(render.failed, 0);
  assert.equal((await db.job.findUniqueOrThrow({ where: { id: job.id } })).status, 'paused');

  const released = await recoverStuckProjects();
  assert.equal(released.includes(project.id), false, '暂停中的项目不能被当成空闲释放');
  assert.equal((await db.project.findUniqueOrThrow({ where: { id: project.id } })).status, 'rendering');
});

test('paused tts keeps the project locked against stuck-project recovery', async () => {
  const { recoverStuckProjects } = await import('../src/lib/project-recovery');
  const { project } = await seed('tts', 'paused', { projectStatus: 'generating_audio' });
  const released = await recoverStuckProjects();
  assert.equal(released.includes(project.id), false);
  assert.equal((await db.project.findUniqueOrThrow({ where: { id: project.id } })).status, 'generating_audio');
});

test('a restarted service can still read the paused job and its progress snapshot', async () => {
  const { PrismaClient } = await import('@prisma/client');
  const { job } = await seed('tts', 'paused', {
    projectStatus: 'generating_audio',
    progress: { completedScenes: 2, totalScenes: 5, message: '已暂停（2/5 个场景已完成）', percent: 36, pausedAt: '2026-11-30T12:00:00.000Z' },
  });
  // A fresh client stands in for a restarted web service: state lives in SQLite, not in memory.
  const restarted = new PrismaClient();
  try {
    const reloaded = await restarted.job.findUniqueOrThrow({ where: { id: job.id }, select: { status: true, kind: true, progress: true } });
    assert.equal(reloaded.status, 'paused');
    assert.equal(reloaded.kind, 'tts');
    const progress = parseJobProgress(reloaded.progress);
    assert.equal(progress?.completedScenes, 2);
    assert.equal(progress?.percent, 36);
    assert.equal(typeof progress?.pausedAt, 'string');
    assert.deepEqual(jobCapabilities(reloaded.status, reloaded.kind), { canPause: false, canResume: true, canCancel: true });
  } finally {
    await restarted.$disconnect();
  }
});

test('#339 回归：对齐阶段收到暂停必须收口为 completed，绝不能永久 pausing（QA 复现）', async () => {
  // 机制复现：旧守卫只认 running 时，pausing 的完成写入会被静默吞掉（count=0）。
  const { project } = await seed('tts', 'running', { projectStatus: 'generating_audio' });
  const job = await db.job.create({
    data: {
      projectId: project.id,
      kind: 'tts',
      status: 'pausing',
      stage: 'aligning_captions',
      progress: JSON.stringify({ message: '语音已生成，正在后台对齐逐词字幕', percent: 90 }),
    },
  });
  const oldGuard = await db.job.updateMany({ where: { id: job.id, status: 'running' }, data: { status: 'completed' } });
  assert.equal(oldGuard.count, 0, '旧的 running 守卫必须复现缺陷（这是 QA 现场的原因）');

  // 修复后的守卫：pausing 也在终结可写集合内 → 工作已完成，自然收口。
  const fixedGuard = await db.job.updateMany({
    where: { id: job.id, status: { in: [...COMPLETION_WRITABLE_STATUSES] } },
    data: { status: 'completed', stage: 'awaiting_review', progress: JSON.stringify({ percent: 100 }) },
  });
  assert.equal(fixedGuard.count, 1);
  const reloaded = await db.job.findUniqueOrThrow({ where: { id: job.id }, select: { status: true, stage: true, progress: true } });
  assert.notEqual(reloaded.status, 'pausing', '暂停请求不能被静默吞掉');
  assert.equal(reloaded.status, 'completed');
  assert.equal(reloaded.stage, 'awaiting_review');
  assert.equal((parseJobProgress(reloaded.progress) as { percent?: number }).percent, 100);
  assert.equal(canWriteCompletion('pausing') && canWriteCompletion('running'), true);
  assert.equal(canWriteCompletion('paused') || canWriteCompletion('cancelling'), false);

  // 静态回归：voice 路由的对齐收口/进度/无对齐三处终结写入必须共用该常量，
  // 防止以后再写死 status:'running'（Next 路由不允许导出内部函数，故用源码契约断言）。
  const source = await readFile(join(repository, 'apps/web/src/app/api/projects/[id]/voice/generate/route.ts'), 'utf8');
  const uses = source.match(/COMPLETION_WRITABLE_STATUSES/g) ?? [];
  assert.ok(uses.length >= 4, `voice 路由应至少 4 处引用 COMPLETION_WRITABLE_STATUSES（import + 3 处写入），实际 ${uses.length}`);
  assert.match(source, /status: \{ in: \[\.\.\.COMPLETION_WRITABLE_STATUSES\] \}/, '完成写入必须使用共享守卫');
});
