import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';

/** Full storyboard pipeline with an unavailable local Ollama service and no remote model path. */
async function main() {
  const repo = process.cwd();
  const sandbox = resolve(repo, 'data', `test-v19-visual-offline-${randomUUID()}`);
  const oldCwd = process.cwd();
  const originalDatabaseUrl = process.env.DATABASE_URL;
  const originalOllamaUrl = process.env.OLLAMA_BASE_URL;
  const originalFetch = globalThis.fetch;
  const workerRequire = createRequire(new URL('../../../apps/worker/package.json', import.meta.url));
  const { bundle } = workerRequire('@remotion/bundler') as { bundle: (input: Record<string, unknown>) => Promise<string> };
  const { renderMedia, renderStill, selectComposition } = workerRequire('@remotion/renderer') as {
    renderMedia: (input: Record<string, unknown>) => Promise<void>;
    renderStill: (input: Record<string, unknown>) => Promise<void>;
    selectComposition: (input: Record<string, unknown>) => Promise<{ width: number; height: number; fps: number; durationInFrames: number }>;
  };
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
    const { processProject } = await import('../src/lib/pipeline');
    const { writeImportSettings } = await import('../src/lib/brand-kit-pending');
    const project = await db.project.create({
      data: {
        name: '离线 VisualPlan 全流程验证',
        sourceText: '# 缓存规则\nHTTP 缓存保存可复用结果。缓存失效时客户端重新读取服务器数据，平均响应时间从 240 毫秒降至 160 毫秒。',
        styleId: 'minimal-tech',
        status: 'analyzing',
      },
    });
    const job = await db.job.create({ data: { projectId: project.id, kind: 'storyboard', status: 'queued', stage: 'storyboarding' } });
    await writeImportSettings(project.id, { preferLocalAI: true, generationMode: 'standard' });

    const requestedUrls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      requestedUrls.push(url);
      if (!url.startsWith('http://127.0.0.1:11434/')) throw new Error(`Unexpected non-local request: ${url}`);
      throw new Error('simulated offline: Ollama is unavailable');
    }) as typeof fetch;

    await processProject(project.id, 'storyboarding', true);
    const completed = await db.project.findUniqueOrThrow({ where: { id: project.id } });
    const completedJob = await db.job.findUniqueOrThrow({ where: { id: job.id } });
    const storyboard = JSON.parse(completed.storyboardJson ?? '{}') as { scenes?: Array<{ narration: string; visualPlan?: unknown }> };
    assert.equal(completed.status, 'awaiting_review');
    assert.equal(completedJob.status, 'completed');
    assert.ok(requestedUrls.length >= 1, 'the local model was attempted');
    assert.ok(requestedUrls.every(url => url.startsWith('http://127.0.0.1:11434/')), `all model requests stay local: ${requestedUrls.join(', ')}`);
    assert.equal(storyboard.scenes?.length, 1);
    assert.match(storyboard.scenes![0]!.narration, /240|160/, 'local fallback preserves source facts');
    assert.equal(storyboard.scenes![0]!.visualPlan, undefined, 'fallback remains readable without external template assets');

    const snapshot = JSON.parse(completed.storyboardJson ?? '{}');
    const publicDir = join(sandbox, 'apps/web/public');
    const sampleDir = resolve(repo, 'docs/outputs/V1.9.0/offline-fallback');
    const frameDir = resolve(repo, 'docs/screenshots/v1.9.0/offline-fallback');
    await mkdir(sampleDir, { recursive: true });
    await mkdir(frameDir, { recursive: true });
    const snapshotPath = join(sampleDir, 'storyboard.json');
    const videoPath = join(sampleDir, 'offline-rule-fallback.mp4');
    const framePath = join(frameDir, 'offline-rule-fallback_frame-000060.png');
    await writeFile(snapshotPath, JSON.stringify(snapshot, null, 2));
    const serveUrl = await bundle({
      entryPoint: resolve(repo, 'apps/worker/src/entry.tsx'),
      publicDir,
      outDir: join(sandbox, 'remotion-bundle'),
    });
    const inputProps = { storyboard: snapshot };
    const browserExecutable = process.env.REMOTION_BROWSER_EXECUTABLE?.trim()
      || (process.platform === 'win32' && existsSync('C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe')
        ? 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
        : undefined);
    const composition = await selectComposition({ serveUrl, id: 'ExplainerVideo', inputProps, browserExecutable });
    await renderStill({ composition, serveUrl, inputProps, browserExecutable, output: framePath, frame: Math.min(60, composition.durationInFrames - 1), scale: .5 });
    await renderMedia({ composition, serveUrl, inputProps, browserExecutable, codec: 'h264', outputLocation: videoPath, concurrency: 2, scale: .5 });
    assert.ok((await stat(snapshotPath)).size > 0);
    assert.ok((await stat(framePath)).size > 1000, 'a visible fallback frame is rendered');
    assert.ok((await stat(videoPath)).size > 10_000, 'the offline fallback storyboard produces an MP4');
    console.log('PASS: local-only processProject completes with an unavailable Ollama service, persists a fact-preserving fallback scene, and sends no non-local model request.');
    console.log(`PASS: offline fallback snapshot and sample MP4 rendered: ${snapshotPath}; ${videoPath}`);
  } finally {
    globalThis.fetch = originalFetch;
    if (disconnect) await disconnect();
    process.chdir(oldCwd);
    if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = originalDatabaseUrl;
    if (originalOllamaUrl === undefined) delete process.env.OLLAMA_BASE_URL; else process.env.OLLAMA_BASE_URL = originalOllamaUrl;
    await rm(sandbox, { recursive: true, force: true, maxRetries: 15, retryDelay: 500 });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
