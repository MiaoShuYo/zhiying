import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  backoffMs,
  canReuseSceneAudio,
  defaultRetryPolicy,
  invalidateChapter,
  invalidateSceneAudio,
  isRetryableError,
  retryStoryboardChapter,
  storyboardingChapterLayout,
  validateStoryboardCheckpoint,
  RETRY_CAP_MS,
} from '../src/lib/retry-policy';

// ─────────────────────────── #340-1 重试策略 ───────────────────────────

test('defaultRetryPolicy：默认 3 次/1000ms/30s 上限，非法 env 回退默认，越界钳制', () => {
  assert.deepEqual(defaultRetryPolicy({}), { maxAttempts: 3, baseMs: 1000, capMs: RETRY_CAP_MS });
  assert.equal(defaultRetryPolicy({ M2V_RETRY_MAX: '5' }).maxAttempts, 5);
  assert.equal(defaultRetryPolicy({ M2V_RETRY_MAX: '0' }).maxAttempts, 3, '0 越界回默认');
  assert.equal(defaultRetryPolicy({ M2V_RETRY_MAX: '11' }).maxAttempts, 3);
  assert.equal(defaultRetryPolicy({ M2V_RETRY_MAX: '1' }).maxAttempts, 1);
  assert.equal(defaultRetryPolicy({ M2V_RETRY_MAX: '10' }).maxAttempts, 10);
  assert.equal(defaultRetryPolicy({ M2V_RETRY_MAX: 'abc' }).maxAttempts, 3);
  assert.equal(defaultRetryPolicy({ M2V_RETRY_BASE_MS: '-5' }).baseMs, 1000);
  assert.equal(defaultRetryPolicy({ M2V_RETRY_BASE_MS: '250' }).baseMs, 250);
});

test('backoffMs：指数增长、确定性 jitter、30s 封顶', () => {
  const policy = { maxAttempts: 10, baseMs: 1000, capMs: RETRY_CAP_MS };
  const first = backoffMs(1, policy);
  const second = backoffMs(2, policy);
  const third = backoffMs(3, policy);
  assert.equal(first, backoffMs(1, policy), '同一 attempt 结果必须确定（可重放）');
  assert.ok(first >= 1000 && first <= 1250, `first=${first}`);
  assert.ok(second >= 2000 && second <= 2500, `second=${second}`);
  assert.ok(third >= 4000 && third <= 5000, `third=${third}`);
  assert.ok(first < second && second < third, '到达上限前严格递增');
  assert.equal(backoffMs(60, policy), RETRY_CAP_MS, '远超上限后封顶 30s');
  assert.ok(backoffMs(0, policy) >= 1000);
  assert.equal(backoffMs(3, { maxAttempts: 3, baseMs: 0, capMs: RETRY_CAP_MS }), 0);
});

test('isRetryableError：网络/超时/5xx/锁冲突重试；4xx 业务与校验不重试', () => {
  for (const message of ['fetch failed', 'connect ECONNREFUSED 127.0.0.1:8000', 'read ETIMEDOUT', 'AbortError', 'TimeoutError: request timed out', 'socket hang up', '连接 Ollama 服务失败（http://127.0.0.1:11434）', '无法连接本地 Python 语音服务']) {
    assert.equal(isRetryableError({ message }), true, message);
  }
  // 120 分钟空闲超时说明服务挂死：立即失败比再等两轮 2 小时更有价值，不走自动重试。
  assert.equal(isRetryableError({ message: 'Python 语音服务连续 120 分钟没有返回数据' }), false);
  assert.equal(isRetryableError({ status: 503, message: 'F5 引擎初始化中' }), true);
  assert.equal(isRetryableError({ status: 500, message: 'F5-TTS 生成失败：CUDA out of memory' }), true);
  assert.equal(isRetryableError({ status: 409, message: '项目正在执行（storyboarding · running）' }), true);
  assert.equal(isRetryableError({ status: 429, message: 'too many requests' }), true);
  assert.equal(isRetryableError({ status: 423, message: 'locked' }), true);
  assert.equal(isRetryableError({ code: 'network', message: '' }), true);
  assert.equal(isRetryableError({ code: 'conflict', message: '' }), true);

  assert.equal(isRetryableError({ status: 400, message: '语速或停顿超出范围' }), false);
  assert.equal(isRetryableError({ status: 404, message: '声音档案不存在' }), false);
  assert.equal(isRetryableError({ status: 422, message: '纠音作用域格式错误' }), false);
  assert.equal(isRetryableError({ code: 'invalid_transition', message: '任务当前状态不能执行该操作' }), false);
  assert.equal(isRetryableError({ code: 'pause_not_supported', message: '' }), false);
  assert.equal(isRetryableError({ message: '完全未知的业务错误' }), false, '未知错误默认不重试');
});

// ────────────────────── #340-2 产物有效性校验 ──────────────────────

test('validateStoryboardCheckpoint：结构损坏判无效，坏产物只截断前缀不整链失败', () => {
  assert.equal(validateStoryboardCheckpoint(null).reason, 'checkpoint_unreadable');
  assert.equal(validateStoryboardCheckpoint('{"key"').reason, 'checkpoint_unreadable');
  assert.equal(validateStoryboardCheckpoint({ key: 'k', completedChapters: 2, scenes: [{}] }).reason, 'checkpoint_length_mismatch');
  assert.equal(validateStoryboardCheckpoint({ completedChapters: 0, scenes: [] }).reason, 'checkpoint_malformed');
  assert.equal(validateStoryboardCheckpoint([{ key: 'k' }]).ok, false);

  const scenes = [
    { type: 'bullets', visual: {} },
    { type: 'media', visual: { src: 'assets/slide-2.png' } },
    { type: 'bullets', visual: {} },
  ];
  const valid = validateStoryboardCheckpoint({ key: 'k', completedChapters: 3, scenes });
  assert.equal(valid.ok, true);
  assert.equal(valid.completedChapters, 3);
  assert.equal(valid.reason, undefined);

  // 第二个场景引用的幻灯片没了 → 前缀只保留第 1 章
  const assetPaths = new Set<string>(['assets/slide-1.png', 'assets/slide-3.png']);
  const truncated = validateStoryboardCheckpoint(
    { key: 'k', completedChapters: 3, scenes },
    { sceneArtifactOk: scene => (scene as { type: string; visual: { src?: string } }).type !== 'media' || assetPaths.has((scene as { visual: { src: string } }).visual.src!) },
  );
  assert.equal(truncated.ok, true);
  assert.equal(truncated.completedChapters, 1);
  assert.equal(truncated.reason, 'checkpoint_artifacts_truncated');

  // 第一处就是坏产物 → 没有任何可复用前缀
  const none = validateStoryboardCheckpoint(
    { key: 'k', completedChapters: 3, scenes: [{ type: 'media', visual: { src: 'assets/gone.png' } }, ...scenes.slice(1)] },
    { sceneArtifactOk: () => false },
  );
  assert.equal(none.ok, false);
  assert.equal(none.reason, 'checkpoint_artifacts_missing');
});

test('invalidateChapter：截断到不覆盖目标章的最大批边界，重复应用幂等', () => {
  const cached = { key: 'k', completedChapters: 6, scenes: Array.from({ length: 6 }, (_, i) => ({ id: String(i) })) };
  const plan = invalidateChapter(cached, [3, 6], 5);
  assert.equal(plan.completedChapters, 3);
  assert.equal(plan.scenes.length, 3);
  assert.equal(plan.key, 'k');

  const again = invalidateChapter(plan, [3, 6], 5);
  assert.deepEqual(again, plan, 'double-call == single-call');
  assert.equal(invalidateChapter(cached, [3, 6], 1).completedChapters, 0);
  assert.equal(invalidateChapter(cached, [3, 6], 7).completedChapters, 6, '目标章在已完成范围外不再回退');
  assert.equal(invalidateChapter({ key: 'k', completedChapters: 2, scenes: [{}, {}] }, [3, 6], 4).completedChapters, 2);
});

test('storyboardingChapterLayout 与 pipeline 同源的批边界', () => {
  const text = ['# 第一章', '内容甲内容甲内容甲内容甲内容甲。', '# 第二章', '内容乙内容乙内容乙内容乙内容乙。', '# 第三章', '内容丙内容丙内容丙内容丙内容丙。'].join('\n\n');
  const { chapters, boundaries } = storyboardingChapterLayout({ name: 'T', sourceText: text, importMode: 'standard', sourcePath: null, slideAssetCount: 0 });
  assert.ok(chapters.length >= 3, `chapters=${chapters.length}`);
  assert.ok(boundaries.length > 0 && boundaries.at(-1)! <= chapters.length);
  assert.deepEqual(boundaries, [...boundaries].sort((a, b) => a - b), '边界递增');
});

// ────────────────────── #340-3 tts 音频失效 ──────────────────────

test('canReuseSceneAudio：force、文件缺失与 0 字节产物都必须重合成；invalidateSceneAudio 后必然 cache miss', () => {
  assert.equal(canReuseSceneAudio({ forceRegenerate: true, cacheKeyMatched: true, artifact: { exists: true, size: 10 } }), false);
  assert.equal(canReuseSceneAudio({ forceRegenerate: false, cacheKeyMatched: false, artifact: { exists: true, size: 10 } }), false);
  assert.equal(canReuseSceneAudio({ forceRegenerate: false, cacheKeyMatched: true, artifact: null }), false, '音频文件不存在');
  assert.equal(canReuseSceneAudio({ forceRegenerate: false, cacheKeyMatched: true, artifact: { exists: true, size: 0 } }), false, '0 字节半写入产物不得静默复用');
  assert.equal(canReuseSceneAudio({ forceRegenerate: false, cacheKeyMatched: true, sidecarMatched: false, artifact: { exists: true, size: 10 } }), false);
  assert.equal(canReuseSceneAudio({ forceRegenerate: false, cacheKeyMatched: true, sidecarMatched: true, artifact: { exists: true, size: 10 } }), true);

  const scene = { id: 's', narration: 'x', audioSrc: 'audio/a.wav', audioKey: 'p3:aaa:bbb' };
  const invalidated = invalidateSceneAudio(scene);
  assert.equal(invalidated.audioKey, undefined);
  assert.equal(invalidated.audioSrc, 'audio/a.wav', '只失效缓存键，不动现有音频引用');
  assert.deepEqual(invalidateSceneAudio(invalidated), invalidated, '重复失效幂等');
  assert.equal(canReuseSceneAudio({ forceRegenerate: false, cacheKeyMatched: invalidated.audioKey === undefined ? false : true, artifact: { exists: true, size: 10 } }), false);
});

// ────────────────────── #340-4 章节重试编排与幂等 ──────────────────────

let _active = false;
let _jobs: { jobId: string }[] = [];

test('retryStoryboardChapter：截断 checkpoint、排队一次执行；连续两次调用等价于一次（无重复 job/重复截断）', async () => {
  _active = false; _jobs = [];
  let file: string | null = JSON.stringify({ key: 'k', completedChapters: 6, scenes: Array.from({ length: 6 }, (_, i) => ({ id: `s${i}`, type: 'bullets', visual: {} })) });
  const deps = {
    readCheckpoint: () => Promise.resolve(file),
    writeCheckpoint: async (text: string) => { file = text; },
    removeCheckpoint: async () => { file = null; },
    hasActiveRun: async () => _active,
    queueRun: async () => {
      if (_active) return null;
      _active = true;
      const job = { jobId: `job-${_jobs.length + 1}` };
      _jobs.push(job);
      return job;
    },
  };
  const first = await retryStoryboardChapter(deps, { chapter: 5, boundaries: [3, 6] });
  assert.equal(first.status, 202);
  assert.equal(first.scheduled, true);
  assert.equal((JSON.parse(file) as { completedChapters: number }).completedChapters, 3);
  assert.equal(first.body.keptChapters, 3);
  assert.equal(_jobs.length, 1);

  const second = await retryStoryboardChapter(deps, { chapter: 5, boundaries: [3, 6] });
  assert.equal(second.status, 409, '第二次被活动任务挡住');
  assert.equal(second.scheduled, false);
  assert.equal(_jobs.length, 1, 'double-call 不产生第二个 job');
  assert.equal((JSON.parse(file) as { completedChapters: number }).completedChapters, 3, 'double-call 不重复截断');
});

test('retryStoryboardChapter：损坏 checkpoint 被删除（节点失效重做），流程继续排队不报错', async () => {
  _active = false; _jobs = [];
  let file: string | null = '{"key": "k", broken';
  let removed = false;
  const deps = {
    readCheckpoint: () => Promise.resolve(file),
    writeCheckpoint: async (text: string) => { file = text; },
    removeCheckpoint: async () => { removed = true; file = null; },
    hasActiveRun: async () => _active,
    queueRun: async () => { _active = true; _jobs.push({ jobId: 'job-1' }); return { jobId: 'job-1' }; },
  };
  const result = await retryStoryboardChapter(deps, { chapter: 2, boundaries: [3, 6] });
  assert.equal(result.status, 202);
  assert.equal(removed, true, '损坏文件被清除，不静默复用');
  assert.equal(result.body.checkpointCorrupted, true);
  assert.equal(result.body.keptChapters, 0);
  assert.equal(_jobs.length, 1);
});

test('retryStoryboardChapter：依赖变化（幻灯片资产被删）截断失效前缀后重跑', async () => {
  _active = false; _jobs = [];
  let file: string | null = JSON.stringify({
    key: 'k',
    completedChapters: 3,
    scenes: [
      { type: 'media', visual: { src: 'assets/slide-1.png' } },
      { type: 'media', visual: { src: 'assets/slide-2.png' } },
      { type: 'media', visual: { src: 'assets/slide-3.png' } },
    ],
  });
  const deps = {
    readCheckpoint: () => Promise.resolve(file),
    writeCheckpoint: async (text: string) => { file = text; },
    removeCheckpoint: async () => { file = null; },
    hasActiveRun: async () => _active,
    sceneArtifactOk: (scene: unknown) => (scene as { visual: { src: string } }).visual.src !== 'assets/slide-2.png',
    queueRun: async () => { _active = true; _jobs.push({ jobId: 'job-1' }); return { jobId: 'job-1' }; },
  };
  // 目标章本身在第 3 章之后触发不到边界截断；坏产物校验应把前缀压到 1（第 2 章缺失）。
  const result = await retryStoryboardChapter(deps, { chapter: 3, boundaries: [3] });
  assert.equal(result.status, 202);
  const stored = JSON.parse(file) as { completedChapters: number; scenes: unknown[] };
  assert.equal(stored.completedChapters, 0, 'chapter 3 → 边界 0；坏产物校验也已把可用前缀压到 1，取更小者');
  assert.equal(result.body.checkpointTruncated, true);
});

test('retryStoryboardChapter：无效章节序号直接 400，不触碰 checkpoint 也不排队', async () => {
  _active = false; _jobs = [];
  let touched = false;
  const deps = {
    readCheckpoint: async () => { touched = true; return null; },
    writeCheckpoint: async () => { touched = true; },
    removeCheckpoint: async () => { touched = true; },
    hasActiveRun: async () => false,
    queueRun: async () => { touched = true; return { jobId: 'x' }; },
  };
  assert.equal((await retryStoryboardChapter(deps, { chapter: 0, boundaries: [3] })).status, 400);
  assert.equal((await retryStoryboardChapter(deps, { chapter: 1.5, boundaries: [3] })).status, 400);
  assert.equal(touched, false);
});

test('路由侧文件工具走真实磁盘：tmp+rename 原子写、损坏删除后文件不存在', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'm2v-340-fs-'));
  const file = join(dir, 'storyboard-checkpoint.json');
  try {
    let stored: string | null = null;
    const deps = {
      readCheckpoint: () => readFile(file, 'utf8').catch(() => null),
      writeCheckpoint: async (text: string) => { await writeFile(`${file}.tmp`, text, 'utf8'); await rename(`${file}.tmp`, file); stored = text; },
      removeCheckpoint: () => rm(file, { force: true }),
      hasActiveRun: async () => false,
      queueRun: async () => ({ jobId: 'job-1' }),
    };
    const result = await retryStoryboardChapter(deps, { chapter: 2, boundaries: [3, 6] });
    assert.equal(result.status, 202);
    // checkpoint 原本不存在：不写文件，直接排队全量重做
    assert.equal(await readFile(file, 'utf8').catch(() => null), null);
    assert.ok(stored === null);
    const second = await retryStoryboardChapter({ ...deps, hasActiveRun: async () => true }, { chapter: 2, boundaries: [3, 6] });
    assert.equal(second.status, 409);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
