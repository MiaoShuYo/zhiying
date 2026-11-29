import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

/** Regenerate a locked scene, persist it, then simulate fresh TTS timings through the save path. */
async function main() {
  const repo = process.cwd();
  const sandbox = resolve(repo, 'data', `test-v19-visual-regenerate-${randomUUID()}`);
  const oldCwd = process.cwd();
  const originalDatabaseUrl = process.env.DATABASE_URL;
  const originalOllamaUrl = process.env.OLLAMA_BASE_URL;
  const originalFetch = globalThis.fetch;
  let disconnect: (() => Promise<void>) | undefined;

  await mkdir(join(sandbox, 'apps/web/public/audio'), { recursive: true });
  await mkdir(join(sandbox, 'data'), { recursive: true });
  process.env.DATABASE_URL = `file:${join(sandbox, 'test.db').replaceAll('\\', '/')}`;
  process.env.OLLAMA_BASE_URL = 'http://127.0.0.1:11434';
  const sql = execFileSync(process.execPath, [
    join(repo, 'apps/web/node_modules/prisma/build/index.js'), 'migrate', 'diff', '--from-empty',
    '--to-schema-datamodel', join(repo, 'apps/web/prisma/schema.prisma'), '--script',
  ], { env: process.env, encoding: 'utf8' });
  const database = new DatabaseSync(join(sandbox, 'test.db'));
  database.exec(sql);
  database.close();
  process.chdir(join(sandbox, 'apps/web'));

  try {
    const { db } = await import('../src/lib/db');
    disconnect = () => db.$disconnect();
    const { saveStoryboard, regenerateScene } = await import('../src/lib/pipeline');
    const { resolveVisualBeatTimeline, StoryboardSchema } = await import('@m2v/schema');
    const project = await db.project.create({
      data: {
        name: '锁定图表再生成',
        sourceText: '# 缓存原理\n缓存用于保存可复用结果。缓存失效时客户端重新读取服务器数据。平均响应时间从 240 毫秒降至 160 毫秒。',
        styleId: 'minimal-tech',
        status: 'awaiting_review',
      },
    });
    const initial = StoryboardSchema.parse({
      title: project.name,
      styleId: 'minimal-tech',
      transition: 'none',
      scenes: [{
        id: randomUUID(),
        type: 'chart',
        title: '缓存原理',
        narration: '缓存用于保存可复用结果。平均响应时间从 240 毫秒降至 160 毫秒。',
        duration: 12,
        visual: { data: [{ label: '平均响应时间', value: 160 }] },
        visualPlan: {
          templateId: 'chart',
          manualOverride: true,
          provenance: 'user',
          keyFocus: '用户锁定的缓存与性能图表',
          beats: [
            { id: 'cache-beat', narrationText: '缓存用于保存可复用结果。', targetIds: ['chart-1'] },
            { id: 'latency-beat', narrationText: '平均响应时间从 240 毫秒降至 160 毫秒。', targetIds: ['chart-1'] },
          ],
        },
        audioSrc: 'audio/old.wav',
        audioDuration: 8,
        wordTimings: [
          { text: '缓存用于保存可复用结果。', start: 0.2, end: 0.8 },
          { text: '平均响应时间从 240 毫秒降至 160 毫秒。', start: 1.2, end: 2.2 },
        ],
        subtitleCues: [{ text: '旧字幕时间', start: 1.2, end: 2.2 }],
      }],
    });
    await saveStoryboard(project.id, initial);

    let localRequests = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      assert.ok(url.startsWith('http://127.0.0.1:11434/'), `regeneration uses local Ollama only: ${url}`);
      localRequests += 1;
      const payload = {
        message: { content: JSON.stringify({ narration: '缓存用于保存可复用结果，失效时再读取源数据。平均响应时间仍从 240 毫秒降至 160 毫秒。' }) },
        done_reason: 'stop',
      };
      return new Response(`${JSON.stringify(payload)}\n`, { headers: { 'content-type': 'application/x-ndjson' } });
    }) as typeof fetch;

    const before = (await db.project.findUniqueOrThrow({ where: { id: project.id } })).storyboardJson!;
    const beforeBoard = StoryboardSchema.parse(JSON.parse(before));
    const beforeScene = beforeBoard.scenes[0]!;
    const beforeFrames = resolveVisualBeatTimeline(beforeScene, 30);
    const regenerated = await regenerateScene(project.id, beforeScene.id);
    assert.equal(localRequests, 1);
    const regeneratedScene = regenerated.scenes[0]!;
    assert.deepEqual(regeneratedScene.visual, beforeScene.visual, 'manual visual data survives regeneration');
    assert.deepEqual(regeneratedScene.visualPlan, beforeScene.visualPlan, 'manual VisualPlan and semantic beats survive regeneration');
    assert.notEqual(regeneratedScene.narration, beforeScene.narration, 'narration can be refreshed');
    assert.equal(regeneratedScene.audioSrc, undefined, 'old audio is invalidated');
    assert.equal(regeneratedScene.wordTimings, undefined, 'old word timings are invalidated');
    assert.equal(regeneratedScene.subtitleCues, undefined, 'old hand-timed subtitles are invalidated');

    const refreshed = await saveStoryboard(project.id, {
      ...regenerated,
      scenes: [{
        ...regeneratedScene,
        audioSrc: 'audio/new.wav',
        audioDuration: 10,
        wordTimings: [
          { text: '缓存用于保存可复用结果。', start: 2.2, end: 3.1 },
          { text: '平均响应时间从 240 毫秒降至 160 毫秒。', start: 5.2, end: 6.4 },
        ],
        subtitleCues: [{ text: '新 TTS 字幕时间', start: 5.2, end: 6.4 }],
      }],
    });
    const afterFrames = resolveVisualBeatTimeline(refreshed.scenes[0]!, 30);
    assert.ok(afterFrames[0]!.startFrame > beforeFrames[0]!.startFrame, 'new TTS timings shift beat frame positions');
    assert.ok(afterFrames[1]!.startFrame > beforeFrames[1]!.startFrame, 'later narration beat follows updated word timing');
    assert.deepEqual(refreshed.scenes[0]!.visual, beforeScene.visual);
    assert.deepEqual(refreshed.scenes[0]!.visualPlan, beforeScene.visualPlan);
    assert.deepEqual(refreshed.scenes[0]!.wordTimings, [
      { text: '缓存用于保存可复用结果。', start: 2.2, end: 3.1 },
      { text: '平均响应时间从 240 毫秒降至 160 毫秒。', start: 5.2, end: 6.4 },
    ]);
    const safeBoard = await saveStoryboard(project.id, {
      ...refreshed,
      scenes: [{ ...refreshed.scenes[0]!, visualPlan: { templateId: 'invalid-template', css: 'display:none' } }],
    });
    assert.equal(safeBoard.scenes[0]!.visualPlan, undefined, 'invalid plan data is dropped at the storyboard save boundary');
    assert.deepEqual(safeBoard.scenes[0]!.visual, beforeScene.visual, 'invalid plan fallback retains structured visible content');
    console.log('PASS: locked VisualPlan/visual survive real regeneration and save; stale audio/captions clear; fresh TTS timings move beat frames; invalid plan saves retain a readable scene.');
  } finally {
    globalThis.fetch = originalFetch;
    if (disconnect) await disconnect();
    process.chdir(oldCwd);
    if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = originalDatabaseUrl;
    if (originalOllamaUrl === undefined) delete process.env.OLLAMA_BASE_URL; else process.env.OLLAMA_BASE_URL = originalOllamaUrl;
    await rm(sandbox, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
