import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { bundle } from '@remotion/bundler';
import { openBrowser, renderMedia, selectComposition } from '@remotion/renderer';
import { autoFixVisualQuality, StoryboardSchema, visualQualityAudit, type Storyboard } from '@m2v/schema';
import { captureVisualQaPreflight, finalizeVisualQaAfterRender, visualQaChromiumOptions } from '../src/visual-qa';

const repo = process.cwd();
const artifactRoot = resolve(repo, 'docs', 'screenshots', 'v1.9.0', 'visual-qa-cpu-offline');
const outputRoot = resolve(repo, 'docs', 'outputs', 'V1.9.0', 'visual-qa-cpu-offline');
const edge = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const browserExecutable = process.env.REMOTION_BROWSER_EXECUTABLE?.trim()
  || (process.platform === 'win32' && existsSync(edge) ? edge : undefined);
const fps = 30;

const steps = [
  '接收请求并记录编号', '解析路径与查询参数', '检查调用方身份', '验证输入字段',
  '读取权限配置', '查询缓存响应', '必要时读取主库', '检查记录状态',
  '组装响应结构', '更新可复用缓存', '记录耗时与错误', '返回结果并结束追踪',
];

function boardFor(aspectRatio: '16:9' | '9:16'): Storyboard {
  return StoryboardSchema.parse({
    title: 'V1.9.0 离线视觉 QA 固定样例', aspectRatio, styleId: 'minimal-tech',
    transition: 'crossfade', transitionDuration: 0.5,
    subtitles: { enabled: false },
    scenes: [
      {
        id: 'qa-dense-flow', type: 'timeline', title: '一次请求的处理步骤',
        narration: steps.map((step, index) => `第 ${index + 1} 步：${step}。`).join(''), duration: 12,
        visual: { items: steps.map((label, index) => ({ date: `阶段 ${index + 1}`, label })) },
      },
      {
        id: 'qa-clean-summary', type: 'title', title: '流程完成状态',
        narration: '十二个处理步骤已按顺序完成。', duration: 4,
        visual: {},
      },
    ],
  });
}

function cleanBaselineBoard(aspectRatio: '16:9' | '9:16'): Storyboard {
  return StoryboardSchema.parse({
    title: 'V1.9.0 QA 清洁基线', aspectRatio, styleId: 'minimal-tech',
    transition: 'crossfade', transitionDuration: 0.3,
    subtitles: { enabled: false },
    scenes: [
      { id: 'qa-baseline-a', type: 'title', title: '清晰基准标题', narration: '基准画面清晰可读。', duration: 2, visual: {} },
      { id: 'qa-baseline-b', type: 'title', title: '流程完整结束', narration: '所有步骤按序完成。', duration: 2, visual: {} },
    ],
  });
}

function sha256(data: Buffer | string) {
  return createHash('sha256').update(data).digest('hex');
}

async function hashFile(path: string) {
  return sha256(await readFile(path));
}

async function listFiles(path: string): Promise<string[]> {
  const entries = await readdir(path, { withFileTypes: true });
  const nested = await Promise.all(entries.map(entry => {
    const fullPath = join(path, entry.name);
    return entry.isDirectory() ? listFiles(fullPath) : [fullPath];
  }));
  return nested.flat();
}

function installOfflineRequestGuard(browser: Awaited<ReturnType<typeof openBrowser>>) {
  const blocked: string[] = [];
  let observed = 0;
  const pending: Promise<void>[] = [];
  browser.on('targetcreated', target => {
    if (target.type() !== 'page') return;
    const task = target.createCDPSession().then(async session => {
      await session.send('Network.enable');
      await session.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
      session.on('Fetch.requestPaused', event => {
        observed += 1;
        const url = new URL(event.request.url);
        const allowed = ['data:', 'blob:', 'file:'].includes(url.protocol)
          || ['localhost', '127.0.0.1', '::1'].includes(url.hostname);
        if (!allowed) {
          blocked.push(url.href);
          void session.send('Fetch.failRequest', { requestId: event.requestId, errorReason: 'BlockedByClient' }).catch(() => {});
        } else void session.send('Fetch.continueRequest', { requestId: event.requestId }).catch(() => {});
      });
    }).catch(error => { blocked.push(`request guard setup failed: ${String(error)}`); });
    pending.push(task);
  });
  return {
    get blocked() { return [...blocked]; },
    get observed() { return observed; },
    async settle() { await Promise.all(pending); },
  };
}

async function renderVariant(args: {
  serveUrl: string;
  board: Storyboard;
  aspect: '16:9' | '9:16';
  version: 'baseline' | 'before' | 'after';
}) {
  const { serveUrl, board, aspect, version } = args;
  const artifactDir = join(artifactRoot, aspect.replace(':', '-'), version);
  const outputDir = join(outputRoot, aspect.replace(':', '-'));
  const resolvedArtifact = resolve(artifactDir);
  const resolvedRoot = resolve(artifactRoot) + (process.platform === 'win32' ? '\\' : '/');
  assert.ok(resolvedArtifact.startsWith(resolvedRoot), 'artifact cleanup stays inside the fixed QA directory');
  await rm(artifactDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  await mkdir(artifactDir, { recursive: true });
  await mkdir(outputDir, { recursive: true });
  const output = join(outputDir, `${version}.mp4`);
  await rm(output, { force: true, maxRetries: 5, retryDelay: 100 });
  const props = { storyboard: board };
  const browserOptions = visualQaChromiumOptions();
  assert.deepEqual(browserOptions, { gl: 'swiftshader' }, 'explicit CPU-only mode selects SwiftShader');
  const browser = await openBrowser('chrome', { browserExecutable: browserExecutable ?? null, chromiumOptions: browserOptions });
  const network = installOfflineRequestGuard(browser);
  const startedAt = performance.now();
  try {
    const composition = await selectComposition({ serveUrl, id: 'ExplainerVideo', inputProps: props, browserExecutable, puppeteerInstance: browser });
    const expectedSize = aspect === '16:9' ? { width: 1920, height: 1080 } : { width: 1080, height: 1920 };
    assert.deepEqual({ width: composition.width, height: composition.height }, expectedSize);
    const qaComposition = await selectComposition({
      serveUrl, id: 'ExplainerVideo', inputProps: { ...props, visualQaCapture: true }, browserExecutable, puppeteerInstance: browser,
    });
    const captureStarted = performance.now();
    const captureCpu = process.cpuUsage();
    const preflight = await captureVisualQaPreflight({
      board, fps, composition: qaComposition, serveUrl, browser, browserExecutable, artifactDir,
      log: async () => {},
    });
    const captureWallMs = Math.round(performance.now() - captureStarted);
    const captureCpuUsage = process.cpuUsage(captureCpu);
    assert.equal(preflight.warnings.length, 0, `${aspect}/${version} has complete CPU layout captures`);
    const renderStarted = performance.now();
    const renderCpu = process.cpuUsage();
    await renderMedia({
      composition, serveUrl, inputProps: props, browserExecutable, puppeteerInstance: browser,
      codec: 'h264', outputLocation: output, scale: 0.5, concurrency: 2, logLevel: 'error',
    });
    const renderWallMs = Math.round(performance.now() - renderStarted);
    const renderCpuUsage = process.cpuUsage(renderCpu);
    const finalizeStarted = performance.now();
    const finalizeCpu = process.cpuUsage();
    const finalQa = await finalizeVisualQaAfterRender({
      board, fps, finalVideo: output, artifactDir, plan: preflight.plan, captures: preflight.captures,
      preflightReport: preflight.report, warnings: preflight.warnings,
    });
    const finalizeWallMs = Math.round(performance.now() - finalizeStarted);
    const finalizeCpuUsage = process.cpuUsage(finalizeCpu);
    await network.settle();
    assert.deepEqual(network.blocked, [], `${aspect}/${version} made no external browser requests`);
    const reportPath = join(artifactDir, 'report.json');
    const report = JSON.parse(await readFile(reportPath, 'utf8')) as {
      completed: boolean; qualityPassed: boolean; findings: Array<{ code: string; sceneId: string; location: { frame: number; screenshotPath?: string } }>;
      evidence: { layout: Array<{ targetId?: string }> };
      captureWarnings: string[]; artifacts: { contactSheet: string; motionStrip: string; evidenceFrames: number; transitionFrames: number };
    };
    assert.equal(report.completed, true, `${aspect}/${version} report completed`);
    assert.equal(report.qualityPassed, report.completed && report.findings.length === 0, 'quality passes only for a completed report with no findings');
    if (version === 'after' && aspect === '9:16') {
      const targets = new Set(report.evidence.layout.map(sample => sample.targetId).filter((target): target is string => Boolean(target)));
      for (let index = 1; index <= steps.length; index += 1) {
        assert.ok(targets.has(`timeline-${index}`), `after MP4 evidence includes visible timeline target ${index}/12`);
      }
    }
    assert.deepEqual(report.captureWarnings, []);
    assert.ok(report.artifacts.evidenceFrames > 0, `${aspect}/${version} has decoded MP4 frame evidence`);
    assert.ok(report.artifacts.transitionFrames > 0, `${aspect}/${version} has transition motion evidence`);
    for (const finding of report.findings) {
      assert.ok(finding.location.frame >= 0);
      assert.ok(finding.location.screenshotPath, `${finding.code} has a frame screenshot location`);
    }
    const contactSheetPath = join(artifactDir, 'contact-sheet.html');
    const motionStripPath = join(artifactDir, 'motion-strip.html');
    assert.ok((await readFile(contactSheetPath, 'utf8')).includes('<figure>'));
    assert.ok((await readFile(motionStripPath, 'utf8')).includes('<figure>'));
    const files = await listFiles(artifactDir);
    const artifactBytes = (await Promise.all(files.map(async file => (await stat(file)).size))).reduce((sum, size) => sum + size, 0);
    const pngCount = files.filter(file => file.toLowerCase().endsWith('.png')).length;
    assert.ok(preflight.plan.entries.length <= 80, 'capture-frame budget is at most 80 frames per render');
    assert.ok(pngCount <= 80, 'PNG budget is at most 80 frames per render');
    assert.ok(artifactBytes <= 180 * 1024 * 1024, 'QA artifact budget is at most 180 MiB per render');
    return {
      aspect, version, output, outputSha256: await hashFile(output),
      reportPath, reportSha256: await hashFile(reportPath),
      contactSheetPath, contactSheetSha256: await hashFile(contactSheetPath),
      motionStripPath, motionStripSha256: await hashFile(motionStripPath),
      preflightFindings: preflight.report.findings.length,
      postRenderFindings: finalQa.report.findings.length,
      findingCodes: [...new Set(finalQa.report.findings.map(item => item.code))],
      qualityPassed: report.qualityPassed,
      evidenceFrames: report.artifacts.evidenceFrames,
      transitionFrames: report.artifacts.transitionFrames,
      layoutCaptureFrames: preflight.captures.size,
      pngCount,
      qaArtifactBytes: artifactBytes,
      browserRequestsObserved: network.observed,
      externalRequestsBlocked: network.blocked.length,
      timing: {
        captureWallMs,
        captureCpuMs: Math.round((captureCpuUsage.user + captureCpuUsage.system) / 1000),
        renderWallMs,
        renderCpuMs: Math.round((renderCpuUsage.user + renderCpuUsage.system) / 1000),
        finalizeWallMs,
        finalizeCpuMs: Math.round((finalizeCpuUsage.user + finalizeCpuUsage.system) / 1000),
        cpuMs: Math.round((captureCpuUsage.user + captureCpuUsage.system + renderCpuUsage.user + renderCpuUsage.system + finalizeCpuUsage.user + finalizeCpuUsage.system) / 1000),
        totalWallMs: Math.round(performance.now() - startedAt),
      },
    };
  } finally {
    await browser.close({ silent: true }).catch(() => {});
  }
}

async function main() {
  assert.equal(process.env.M2V_VISUAL_QA_CPU_ONLY, '1', 'run with M2V_VISUAL_QA_CPU_ONLY=1');
  const runStartedAt = performance.now();
  const runCpu = process.cpuUsage();
  await mkdir(artifactRoot, { recursive: true });
  await mkdir(outputRoot, { recursive: true });
  await rm(join(artifactRoot, 'summary.json'), { force: true });
  const temp = await mkdtemp(join(resolve(repo, 'data', 'tmp'), 'v19-visual-qa-cpu-offline-'));
  try {
    const publicDir = join(temp, 'public');
    await mkdir(publicDir, { recursive: true });
    const serveUrl = await bundle({ entryPoint: resolve(repo, 'apps', 'worker', 'src', 'entry.tsx'), publicDir, outDir: join(temp, 'bundle') });
    const records = [];
    for (const aspect of ['16:9', '9:16'] as const) {
      const clean = await renderVariant({ serveUrl, board: cleanBaselineBoard(aspect), aspect, version: 'baseline' });
      assert.equal(clean.postRenderFindings, 0, `${aspect} actual MP4 clean baseline has no findings`);
      records.push(clean);
      const before = boardFor(aspect);
      const beforeAudit = visualQualityAudit(before, { fps });
      assert.ok(beforeAudit.findings.some(item => item.code === 'density-over-budget' && item.sceneId === 'qa-dense-flow'), `${aspect} fixed pre-repair sample has a real density finding`);
      const repaired = autoFixVisualQuality(before, { fps, maxRounds: 2 });
      assert.ok(repaired.report.autoFixRounds >= 1 && repaired.report.autoFixRounds <= 2);
      assert.deepEqual(repaired.storyboard.scenes.map(scene => scene.narration), before.scenes.map(scene => scene.narration), 'repair preserves all source narration');
      assert.deepEqual(repaired.storyboard.scenes.map(scene => scene.visual), before.scenes.map(scene => scene.visual), 'repair preserves all source facts/visual values');
      assert.deepEqual(before.scenes[0]?.visual && 'items' in before.scenes[0].visual ? before.scenes[0].visual.items.map(item => item.label) : [], steps, 'fixed sample contains all twelve facts before repair');
      assert.deepEqual(repaired.storyboard.scenes[0]?.visual && 'items' in repaired.storyboard.scenes[0].visual ? repaired.storyboard.scenes[0].visual.items.map(item => item.label) : [], steps, 'all twelve facts remain available after repair');
      assert.ok((repaired.storyboard.scenes[0]?.visualBeats?.length ?? 0) > 1, `${aspect} repair stages the dense flow into beats`);
      const afterBaseline = visualQualityAudit(repaired.storyboard, { fps });
      assert.ok(!afterBaseline.findings.some(item => item.code === 'density-over-budget' && item.sceneId === 'qa-dense-flow'), `${aspect} repaired baseline re-audit clears the targeted density finding`);
      for (const [version, board] of [['before', before], ['after', repaired.storyboard]] as const) {
        const record = await renderVariant({ serveUrl, board, aspect, version });
        records.push(record);
      }
      records.push({ aspect, version: 'repair-summary', autoFixRounds: repaired.report.autoFixRounds, sourceNarrationPreserved: true, sourceVisualValuesPreserved: true, preRepairDensityFindings: beforeAudit.findings.filter(item => item.code === 'density-over-budget').length, postRepairDensityFindings: afterBaseline.findings.filter(item => item.code === 'density-over-budget').length });
    }
    const mp4Records = records.filter(item => 'output' in item);
    const byAspect = (aspect: string, version: string) => mp4Records.find(item => item.aspect === aspect && item.version === version)!;
    for (const aspect of ['16:9', '9:16']) {
      const before = byAspect(aspect, 'before');
      const after = byAspect(aspect, 'after');
      assert.ok(before.postRenderFindings > 0, `${aspect} pre-repair MP4 must retain detected QA findings`);
      assert.ok(after.postRenderFindings < before.postRenderFindings, `${aspect} post-repair MP4 must reduce actual QA findings`);
      assert.ok(after.findingCodes.every(code => code !== 'density-over-budget'), `${aspect} post-repair MP4 must clear the target density finding`);
      assert.equal(before.qualityPassed, false, `${aspect} defective pre-repair MP4 is never labeled passed`);
      assert.equal(after.postRenderFindings, 0, `${aspect} after MP4 has no QA findings, including no disabled-subtitle timeout`);
      assert.equal(after.qualityPassed, true, `${aspect} after MP4 reports passed only with empty findings`);
      const clean = byAspect(aspect, 'baseline');
      assert.equal(clean.postRenderFindings, 0, `${aspect} separate rendered baseline has no false positives`);
      assert.equal(clean.qualityPassed, true);
    }
    const summary = {
      schemaVersion: 1,
      purpose: 'CPU-only offline local-bundle Visual QA with a clean baseline and intentionally dense before/after MP4s. Quality passes only when post-render findings are empty.',
      environment: { cpuOnly: true, browserBackend: 'SwiftShader', networkPolicy: 'browser requests allowed only to localhost/127.0.0.1/::1/data/blob/file; external requests blocked and counted', modelCalls: 0, fps, scale: 0.5 },
      results: records,
    };
    const summaryPath = join(artifactRoot, 'summary.json');
    const processCpu = process.cpuUsage(runCpu);
    Object.assign(summary, {
      endToEndCpuMs: Math.round((processCpu.user + processCpu.system) / 1000),
      endToEndWallMs: Math.round(performance.now() - runStartedAt),
      measuredQaStageCpuMs: records.filter(item => 'timing' in item).reduce((sum, item) => sum + item.timing.cpuMs, 0),
      measuredVariantWallMs: records.filter(item => 'timing' in item).reduce((sum, item) => sum + item.timing.totalWallMs, 0),
      totalArtifactBytes: 0,
    });
    await writeFile(summaryPath, JSON.stringify(summary, null, 2), 'utf8');
    const allFiles = await listFiles(artifactRoot);
    const outputFiles = await listFiles(outputRoot);
    (summary as typeof summary & { totalArtifactBytes: number }).totalArtifactBytes = (await Promise.all([...allFiles, ...outputFiles].map(async file => (await stat(file)).size))).reduce((sum, size) => sum + size, 0);
    await writeFile(summaryPath, JSON.stringify(summary, null, 2), 'utf8');
    const finalArtifactFiles = await listFiles(artifactRoot);
    const finalOutputFiles = await listFiles(outputRoot);
    (summary as typeof summary & { totalArtifactBytes: number }).totalArtifactBytes = (await Promise.all([...finalArtifactFiles, ...finalOutputFiles].map(async file => (await stat(file)).size))).reduce((sum, size) => sum + size, 0);
    assert.ok((summary as typeof summary & { endToEndCpuMs: number }).endToEndCpuMs <= 90_000, 'aggregate CPU budget is at most 90 seconds');
    assert.ok((summary as typeof summary & { endToEndWallMs: number }).endToEndWallMs <= 420_000, 'aggregate wall-clock budget is at most 420 seconds');
    assert.ok((summary as typeof summary & { totalArtifactBytes: number }).totalArtifactBytes <= 200 * 1024 * 1024, 'aggregate artifact budget is at most 200 MiB');
    await writeFile(summaryPath, JSON.stringify(summary, null, 2), 'utf8');
    console.log(`CPU-only offline Visual QA passed: ${summaryPath}`);
    console.log(JSON.stringify({ summaryPath, records }, null, 2));
  } finally {
    await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

void main().catch(error => { console.error(error); process.exitCode = 1; });
