/**
 * #338 一键全自动视频生成：约束校验、执行计划、状态机推进与后台驱动。
 *
 * 用 stub ApiClient 而不是 recording fetch，这样能断言「发了哪个请求、带了什么
 * body、用了哪个超时预算」——尤其是语音步必须用长超时（#337-B 的坑）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  AutoDriver,
  KNOWN_ASPECT_RATIOS,
  KNOWN_STYLE_IDS,
  advanceAutoRun,
  buildAutoPlan,
  planIdOf,
  readAutoRun,
  resolveSourceText,
  validateAutoInput,
} from '../src/auto.js';
import { LONG_TIMEOUT_MS } from '../src/config.js';
import { ConfirmationGate } from '../src/confirmation.js';
import { ERROR_CODES, fail, ok, type ToolResult } from '../src/result.js';
import { callTool } from '../src/server.js';
import { createTokenGuard } from '../src/auth.js';
import { context, recordingFetch, absentRegistry } from './helpers.js';
import type { ToolContext } from '../src/registry.js';

type StubCall = { method: string; path: string; options: Record<string, unknown> };
type Handler = (call: StubCall) => unknown;

/** Minimal ToolContext whose api records calls and answers from `handler`. */
function stubCtx(handler: Handler): { ctx: ToolContext; calls: StubCall[] } {
  const calls: StubCall[] = [];
  const ctx = {
    api: {
      url: (path: string) => `http://stub${path}`,
      request: async (method: string, path: string, options: Record<string, unknown> = {}) => {
        const call = { method, path, options };
        calls.push(call);
        const out = handler(call) as ToolResult<unknown> | undefined;
        return out ?? ok({});
      },
    },
    confirmation: new ConfirmationGate('test-token'),
    tokens: absentRegistry(),
  } as unknown as ToolContext;
  return { ctx, calls };
}

const okBody = (payload: unknown) => ok(payload);
const failBody = (message: string) => fail(ERROR_CODES.httpError, message, { status: 500 });

function projectSnapshot(over: Record<string, unknown> = {}) {
  return {
    id: 'p1',
    status: 'awaiting_review',
    storyboard: { scenes: [{ audioSrc: '/audio/a.mp3' }, { audioSrc: '/audio/b.mp3' }] },
    jobs: [{ id: 'job-sb', kind: 'storyboard', status: 'completed', stage: 'awaiting_review' }],
    ...over,
  };
}

// ---------------------------------------------------------------------------
// 约束校验
// ---------------------------------------------------------------------------

test('#338 缺少必填参数与非法约束一次性全部报出', () => {
  const missing = validateAutoInput({});
  assert.equal(missing.ok, false);
  assert.ok(!missing.ok && missing.errors.some(item => item.includes('topic') && item.includes('sourceText')), '必须提示 topic/sourceText 二选一');
  assert.equal(missing.errors.length, 1, `只有必填一项问题，实际：${missing.errors.join(' | ')}`);

  const bad = validateAutoInput({ topic: 'x', aspectRatio: '4:3', styleId: 'neon', language: 'not a language', durationSeconds: 5 });
  assert.equal(bad.ok, false);
  assert.ok(!bad.ok);
  const text = bad.errors.join(' | ');
  assert.match(text, /16:9/);
  assert.match(text, /minimal-tech/);
  assert.match(text, /语言标签/);
  assert.match(text, /10 到 7200/);
  assert.ok(bad.errors.length >= 4, `应一次报出全部问题，实际 ${bad.errors.length}`);

  // 比例/风格的合法值
  for (const aspectRatio of KNOWN_ASPECT_RATIOS) assert.equal(validateAutoInput({ topic: '主题', aspectRatio }).ok, true, aspectRatio);
  for (const styleId of KNOWN_STYLE_IDS) assert.equal(validateAutoInput({ topic: '主题', styleId }).ok, true, styleId);

  // sourceText 长度下限与页面一致
  assert.equal(validateAutoInput({ sourceText: 'short' }).ok, false);
  assert.equal(validateAutoInput({ sourceText: 'x'.repeat(30) }).ok, true);

  // allowIssues 必须是布尔
  assert.equal(validateAutoInput({ topic: 't', allowIssues: 'yes' }).ok, false);
});

test('#338 同约束同 planId，改任一约束即变', () => {
  const a = validateAutoInput({ topic: '量子计算', aspectRatio: '16:9' });
  assert.ok(a.ok);
  const b = validateAutoInput({ topic: '量子计算', aspectRatio: '16:9' });
  const c = validateAutoInput({ topic: '量子计算', aspectRatio: '9:16' });
  assert.ok(b.ok && c.ok);
  assert.equal(planIdOf(a.input), planIdOf(b.input), '相同输入必须得到相同 planId');
  assert.equal(planIdOf(a.input) === planIdOf(c.input), false, '改比例必须换 planId');
  assert.match(planIdOf(a.input), /^plan-[0-9a-f]{16}$/);
});

test('#338 计划如实标注每个约束的强制/仅记录，不谎报生效', () => {
  const plan = buildAutoPlan({ topic: '量子计算', language: 'en', durationSeconds: 120, aspectRatio: '9:16' });
  const byName = new Map(plan.constraints.map(item => [item.name, item]));

  // 强制生效的
  assert.equal(byName.get('aspectRatio')?.enforced, true);
  assert.equal(byName.get('aspectRatio')?.value, '9:16');
  assert.equal(byName.get('styleId')?.enforced, true);
  assert.equal(byName.get('source')?.enforced, true);

  // 仅记录的必须带原因（验收要求：谎报生效才算 FAIL）
  const language = byName.get('language');
  assert.ok(language);
  assert.equal(language.enforced, false);
  assert.ok(language.reason, 'language 未强制时必须写明原因');
  assert.match(language.handling, /跟随资料正文/);

  const duration = byName.get('durationSeconds');
  assert.ok(duration);
  assert.equal(duration.enforced, false);
  assert.ok(duration.reason, 'durationSeconds 未强制时必须写明原因');
  assert.match(duration.handling, /场景 duration 之和/);

  // 5 步计划齐全且每步都指向真实接口
  assert.deepEqual(plan.steps.map(step => step.key), ['source', 'storyboard', 'voice', 'render', 'export']);
  assert.equal(plan.steps.length, 5);
  for (const step of plan.steps) {
    assert.match(step.api, /^(GET|POST) \//, `${step.key} 未指向真实接口：${step.api}`);
    assert.ok(step.title && step.detail);
  }
});

test('#338 主题套固定模板补足 30 字，提供 sourceText 则原样使用', () => {
  const fromTopic = resolveSourceText({ topic: '量子计算' });
  assert.ok(fromTopic.length >= 30, `模板正文过短：${fromTopic.length}`);
  assert.match(fromTopic, /量子计算/);
  assert.match(fromTopic, /主题：/, '应把主题放进资料正文');

  const source = '这是一段足够长的资料正文，用于直接驱动既有的分析与分镜链路。'.repeat(2);
  assert.equal(resolveSourceText({ topic: 'ignored', sourceText: source }), source, '提供 sourceText 时不得改写');
});

// ---------------------------------------------------------------------------
// 状态机推进
// ---------------------------------------------------------------------------

test('#338 待复核门自动提交正文（与页面同一接口）', async () => {
  const sourceText = 'x'.repeat(60);
  const { ctx, calls } = stubCtx(call => {
    if (call.method === 'GET' && call.path === '/api/projects/p1/source') return okBody({ sourceText });
    if (call.method === 'POST' && call.path === '/api/projects/p1/source') return okBody({});
    if (call.path === '/api/projects/p1') {
      return okBody(projectSnapshot(calls.length > 1 ? { status: 'analyzing' } : { status: 'awaiting_source_review', storyboard: null, jobs: [] }));
    }
    return failBody(`意外请求 ${call.method} ${call.path}`);
  });

  const plan = buildAutoPlan({ topic: '主题' });
  const state = await advanceAutoRun(ctx, 'p1', plan);
  assert.ok(!('error' in state), JSON.stringify(state));
  assert.equal(state.phase, 'running');

  const posts = calls.filter(call => call.method === 'POST');
  assert.equal(posts.length, 1, '应只提交一次资料');
  assert.equal(posts[0]!.path, '/api/projects/p1/source');
  assert.deepEqual((posts[0]!.options.json as { text: string }).text, sourceText, '提交的必须是当前正文原文');
});

test('#338 语音步用长超时，不被 30s 默认值掐断', async () => {
  const { ctx, calls } = stubCtx(call => {
    if (call.path === '/api/projects/p1') {
      // 分镜已就绪但场景没有音频 → 应触发语音
      return okBody(projectSnapshot({ storyboard: { scenes: [{ audioSrc: null }, { audioSrc: null }] } }));
    }
    if (call.method === 'POST' && call.path === '/api/projects/p1/voice/generate') return okBody({ message: 'ok' });
    return failBody(`意外请求 ${call.method} ${call.path}`);
  });

  const plan = buildAutoPlan({ topic: '主题' });
  const state = await advanceAutoRun(ctx, 'p1', plan);
  assert.ok(!('error' in state), JSON.stringify(state));

  const voice = calls.find(call => call.method === 'POST' && call.path === '/api/projects/p1/voice/generate');
  assert.ok(voice, '应触发语音生成');
  assert.equal(voice.options.timeoutMs, LONG_TIMEOUT_MS, `语音必须用长超时，实际 ${String(voice.options.timeoutMs)}`);
  assert.ok(LONG_TIMEOUT_MS >= 600_000);
});

test('#338 渲染步默认不带 allowIssues；显式接受时才带', async () => {
  const makeCtx = () => stubCtx(call => {
    if (call.path === '/api/projects/p1') return okBody(projectSnapshot());
    if (call.method === 'POST' && call.path === '/api/projects/p1/render') return okBody({ jobId: 'r1', status: 'queued' });
    return failBody(`意外请求 ${call.method} ${call.path}`);
  });

  const strict = makeCtx();
  await advanceAutoRun(strict.ctx, 'p1', buildAutoPlan({ topic: '主题' }));
  const first = strict.calls.find(call => call.method === 'POST' && call.path === '/api/projects/p1/render');
  assert.ok(first);
  assert.deepEqual(first.options.json, { preset: 'full' }, '默认不得代用户放行阻断项');

  const accepting = makeCtx();
  await advanceAutoRun(accepting.ctx, 'p1', buildAutoPlan({ topic: '主题', allowIssues: true }));
  const second = accepting.calls.find(call => call.method === 'POST' && call.path === '/api/projects/p1/render');
  assert.ok(second);
  assert.deepEqual(second.options.json, { preset: 'full', allowIssues: true, confirmRisks: true }, '显式接受时才携带两个确认位');
});

test('#338 渲染已完成不再重复提交，直接返回成品路径', async () => {
  const { ctx, calls } = stubCtx(call => {
    if (call.path === '/api/projects/p1') {
      return okBody(projectSnapshot({ jobs: [
        { id: 'job-sb', kind: 'storyboard', status: 'completed', stage: 'awaiting_review' },
        { id: 'job-r', kind: 'render', status: 'completed', stage: 'done' },
      ] }));
    }
    return failBody(`意外请求 ${call.method} ${call.path}`);
  });

  const plan = buildAutoPlan({ topic: '主题' });
  const state = await advanceAutoRun(ctx, 'p1', plan);
  assert.ok(!('error' in state), JSON.stringify(state));
  assert.equal(state.phase, 'completed');
  assert.equal(state.step, 'export');
  assert.equal(state.output?.jobId, 'job-r');
  assert.equal(state.output?.path, 'data/projects/p1/output/job-r.mp4');
  assert.match(state.output!.url, /\/api\/projects\/p1\/output\?jobId=job-r$/);
  assert.equal(calls.filter(call => call.method === 'POST').length, 0, '完成后不得再发任何写请求');
});

test('#338 失败如实上报真实原因，不推进、不报成功', async () => {
  const { ctx, calls } = stubCtx(call => {
    if (call.path === '/api/projects/p1') {
      return okBody(projectSnapshot({
        status: 'failed',
        storyboard: null,
        jobs: [{ id: 'job-sb', kind: 'storyboard', status: 'failed', stage: 'storyboarding', error: 'Ollama 连接失败' }],
      }));
    }
    return failBody(`意外请求 ${call.method} ${call.path}`);
  });

  const state = await advanceAutoRun(ctx, 'p1', buildAutoPlan({ topic: '主题' }));
  assert.ok(!('error' in state), JSON.stringify(state));
  assert.equal(state.phase, 'failed', '失败绝不能被报成成功');
  assert.equal(state.step, 'storyboard');
  assert.match(state.message, /Ollama 连接失败/, '必须透出上游真实错误');
  assert.equal(state.job?.status, 'failed');
  assert.equal(calls.filter(call => call.method === 'POST').length, 0, '失败后不得自动重试');
});

test('#338 渲染失败与取消同样如实上报', async () => {
  for (const [status, expected] of [['failed', /渲染炸了/], ['cancelled', /已取消/]] as const) {
    const { ctx } = stubCtx(call => {
      if (call.path === '/api/projects/p1') {
        return okBody(projectSnapshot({ jobs: [
          { id: 'job-sb', kind: 'storyboard', status: 'completed', stage: 'awaiting_review' },
          { id: 'job-r', kind: 'render', status, stage: 'x', ...(status === 'failed' ? { error: '渲染炸了' } : {}) },
        ] }));
      }
      return failBody(`意外请求 ${call.method} ${call.path}`);
    });
    const state = await advanceAutoRun(ctx, 'p1', buildAutoPlan({ topic: '主题' }));
    assert.ok(!('error' in state), JSON.stringify(state));
    assert.equal(state.phase, 'failed', status);
    assert.match(state.message, expected, status);
  }
});

test('#338 任务进行中只等待，不重复提交', async () => {
  const { ctx, calls } = stubCtx(call => {
    if (call.path === '/api/projects/p1') {
      return okBody(projectSnapshot({ jobs: [{ id: 'job-tts', kind: 'tts', status: 'running', stage: 'aligning_captions' }] }));
    }
    return failBody(`意外请求 ${call.method} ${call.path}`);
  });
  const state = await advanceAutoRun(ctx, 'p1', buildAutoPlan({ topic: '主题' }));
  assert.ok(!('error' in state), JSON.stringify(state));
  assert.equal(state.phase, 'running');
  assert.equal(state.step, 'voice');
  assert.match(state.message, /场景语音/);
  assert.equal(calls.filter(call => call.method === 'POST').length, 0, '进行中不得重复提交');
});

test('#338 readAutoRun 不产生任何写请求', async () => {
  const { ctx, calls } = stubCtx(call => okBody(projectSnapshot()));
  const state = await readAutoRun(ctx, 'p1', buildAutoPlan({ topic: '主题' }));
  assert.ok(!('error' in state));
  assert.ok(calls.every(call => call.method === 'GET'), '只读状态不得发写请求');
});

test('#338 项目不存在时给出明确错误', async () => {
  const { ctx } = stubCtx(() => failBody('项目不存在'));
  const state = await advanceAutoRun(ctx, 'nope', buildAutoPlan({ topic: '主题' }));
  assert.ok('error' in state);
  assert.match(state.error, /不存在|读取/);
});

// ---------------------------------------------------------------------------
// 工具层（execute 路径）
// ---------------------------------------------------------------------------

test('#338 zhiying_auto_plan 纯校验：无副作用、非法参数返回 invalid_arguments', async () => {
  const guard = createTokenGuard('test-token');
  const recorder = recordingFetch(() => { throw new Error('计划工具不应发起任何请求'); });
  const ctx = context(recorder);

  const good = await callTool(ctx, guard, 'test-token', 'zhiying_auto_plan', { topic: '量子计算', aspectRatio: '9:16' });
  assert.equal(good.ok, true, JSON.stringify(good));
  assert.ok(good.ok);
  const plan = good.data as { planId: string; steps: unknown[]; constraints: { name: string }[] };
  assert.match(plan.planId, /^plan-/);
  assert.equal(plan.steps.length, 5);

  const bad = await callTool(ctx, guard, 'test-token', 'zhiying_auto_plan', { aspectRatio: '4:3' });
  assert.equal(bad.ok, false);
  assert.ok(!bad.ok && bad.error.code === ERROR_CODES.invalidArguments);
  assert.equal(recorder.calls.length, 0, '计划工具全程零请求');
});

test('#338 zhiying_auto_status 缺 projectId 报参数错误', async () => {
  const guard = createTokenGuard('test-token');
  const recorder = recordingFetch(() => { throw new Error('不应发起请求'); });
  const ctx = context(recorder);
  const result = await callTool(ctx, guard, 'test-token', 'zhiying_auto_status', {});
  assert.equal(result.ok, false);
  assert.ok(!result.ok && result.error.code === ERROR_CODES.invalidArguments);
  assert.match(result.error.message, /projectId/);
  assert.equal(recorder.calls.length, 0);
});

test('#338 zhiying_auto_status 推进并返回阶段与成品', async () => {
  const guard = createTokenGuard('test-token');
  const recorder = recordingFetch(() => {
    // 只有 GET，状态已就绪
    return new Response(JSON.stringify(projectSnapshot({ jobs: [
      { id: 'job-sb', kind: 'storyboard', status: 'completed', stage: 'awaiting_review' },
      { id: 'job-r', kind: 'render', status: 'completed', stage: 'done' },
    ] })), { status: 200, headers: { 'content-type': 'application/json' } });
  });
  const ctx = context(recorder);
  const result = await callTool(ctx, guard, 'test-token', 'zhiying_auto_status', { projectId: 'p1' });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.ok(result.ok);
  const state = result.data as { phase: string; step: string; output?: { path: string } };
  assert.equal(state.phase, 'completed');
  assert.equal(state.step, 'export');
  assert.match(state.output!.path, /job-r\.mp4$/);
  assert.ok(recorder.calls.every(call => call.method === 'GET'), '只读状态');
});

// ---------------------------------------------------------------------------
// 后台驱动
// ---------------------------------------------------------------------------

test('#338 AutoDriver 跟踪运行、推进到终态后自动移除', async () => {
  let renderStatus: string | null = null;
  const { ctx, calls } = stubCtx(call => {
    if (call.path === '/api/projects/p1') {
      return okBody(projectSnapshot({
        jobs: [
          { id: 'job-sb', kind: 'storyboard', status: 'completed', stage: 'awaiting_review' },
          ...(renderStatus ? [{ id: 'job-r', kind: 'render', status: renderStatus, stage: 'x' }] : []),
        ],
      }));
    }
    if (call.method === 'POST' && call.path === '/api/projects/p1/render') { renderStatus = 'queued'; return okBody({ jobId: 'r1' }); }
    return failBody(`意外请求 ${call.method} ${call.path}`);
  });

  const driver = new AutoDriver(ctx, { intervalMs: 10_000, setTimer: () => 0 as unknown as ReturnType<typeof setInterval>, clearTimer: () => {} });
  driver.track('p1', buildAutoPlan({ topic: '主题' }));
  assert.equal(driver.active, 1);

  // tick 1：提交渲染，任务排队中 → 仍在 running，保留跟踪
  await driver.tick();
  assert.equal(driver.active, 1, '仍在 running，应保留跟踪');
  assert.ok(calls.some(call => call.method === 'POST' && call.path === '/api/projects/p1/render'));

  // tick 2：渲染完成 → 移除，不能无限空转
  renderStatus = 'completed';
  await driver.tick();
  assert.equal(driver.active, 0, '完成的运行必须被移除');

  driver.start();
  driver.stop();
  assert.equal(driver.active, 0);
});

test('#338 AutoDriver 传输异常时保留运行，下次 tick 再试', async () => {
  let attempts = 0;
  const { ctx } = stubCtx(() => {
    attempts += 1;
    if (attempts === 1) throw new Error('网络抖动');
    return okBody(projectSnapshot({ jobs: [
      { id: 'job-sb', kind: 'storyboard', status: 'completed', stage: 'awaiting_review' },
      { id: 'job-r', kind: 'render', status: 'completed', stage: 'done' },
    ] }));
  });

  const driver = new AutoDriver(ctx, { intervalMs: 10_000, setTimer: () => 0 as unknown as ReturnType<typeof setInterval>, clearTimer: () => {} });
  driver.track('p1', buildAutoPlan({ topic: '主题' }));

  await driver.tick();
  assert.equal(driver.active, 1, '瞬时异常不应丢弃运行');
  await driver.tick();
  assert.equal(driver.active, 0, '恢复后推进到终态并移除');
  assert.equal(attempts, 2);
});
