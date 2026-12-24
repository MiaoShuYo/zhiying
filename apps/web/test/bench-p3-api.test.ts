/**
 * #372 P3 QA：Web API 路由 + 存储持久化 + 取消/续跑 + 人工评分重算 + CLI 同口径。
 * 全程用本机回环 mock Ollama（127.0.0.1 随机端口）+ 临时 BENCH_STORAGE，不调用任何真实模型/在线付费。
 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_THRESHOLDS, buildReport, exitCodeForVerdict, reportToMarkdown, writeAtomicJson, writeAtomic,
  freshDatasetV1, getBenchRunStatus, recordBenchRating, getBenchReport,
  type GateThresholds, type RunManifest, type RunReport, type SampleResult,
} from '../src/lib/bench/index';
import { runCli } from '../scripts/bench/cli';
import { GET as listDatasetsGET } from '../src/app/api/bench/datasets/route';
import { GET as getDatasetGET } from '../src/app/api/bench/datasets/[id]/route';
import { GET as listRunsGET, POST as startRunPOST } from '../src/app/api/bench/runs/route';
import { GET as getRunGET } from '../src/app/api/bench/runs/[id]/route';
import { POST as cancelRunPOST } from '../src/app/api/bench/runs/[id]/cancel/route';
import { POST as resumeRunPOST } from '../src/app/api/bench/runs/[id]/resume/route';
import { GET as reportGET } from '../src/app/api/bench/runs/[id]/report/route';
import { POST as comparePOST } from '../src/app/api/bench/compare/route';
import { GET as ratingsGET, POST as ratingsPOST } from '../src/app/api/bench/ratings/route';
import { GET as gatesGET, PUT as gatesPUT } from '../src/app/api/bench/gates/route';

type Handler = (req: Request, ctx?: unknown) => Promise<Response>;

let storageDir = '';
let server: Server;
let mockUrl = '';
let mockMode: 'fast' | 'slow' = 'fast';
let mockRequests = 0;
const originalStorage = process.env.BENCH_STORAGE;
const originalOllama = process.env.OLLAMA_BASE_URL;

function call(handler: unknown, req: Request, ctx?: unknown): Promise<Response> {
  return (handler as Handler)(req, ctx);
}

function req(method: string, path: string, body?: unknown, rawBody?: string): Request {
  const payload = rawBody !== undefined ? rawBody : body === undefined ? undefined : JSON.stringify(body);
  return new Request(`http://127.0.0.1${path}`, {
    method,
    ...(payload !== undefined ? { headers: { 'content-type': 'application/json' }, body: payload } : {}),
  });
}

const params = (id: string) => ({ params: Promise.resolve({ id }) });

async function body(res: Response): Promise<any> {
  const text = await res.text();
  try { return JSON.parse(text); } catch { return text; }
}

async function waitFor<T>(probe: () => Promise<T | null | undefined | false>, timeoutMs = 20000, label = 'condition'): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`waitFor 超时：${label}`);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

before(async () => {
  storageDir = mkdtempSync(join(tmpdir(), 'm2v-bench-p3-'));
  process.env.BENCH_STORAGE = storageDir;
  delete process.env.OLLAMA_BASE_URL;
  server = createServer((request, response) => {
    response.on('error', () => { /* 取消时客户端断开 */ });
    if (request.url !== '/api/chat') {
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: 'not found' }));
      return;
    }
    mockRequests += 1;
    let chunks = '';
    request.on('data', chunk => { chunks += chunk; });
    request.on('end', () => {
      const send = () => {
        if (response.writableEnded || response.destroyed) return;
        try {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({
            message: { content: '（P3 夹具输出）' },
            prompt_eval_count: 12,
            eval_count: 6,
            total_duration: 2_000_000,
            load_duration: 100_000,
          }));
        } catch { /* 客户端已断开 */ }
      };
      if (mockMode === 'slow') setTimeout(send, 120);
      else setTimeout(send, 2);
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  mockUrl = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
  if (originalStorage === undefined) delete process.env.BENCH_STORAGE;
  else process.env.BENCH_STORAGE = originalStorage;
  if (originalOllama === undefined) delete process.env.OLLAMA_BASE_URL;
  else process.env.OLLAMA_BASE_URL = originalOllama;
  rmSync(storageDir, { recursive: true, force: true });
});

test('#372-P3 API-01 数据集读端点：列表/详情/未知版本 404', async () => {
  const list = await call(listDatasetsGET, req('GET', '/api/bench/datasets'));
  assert.equal(list.status, 200);
  const listed = await body(list);
  assert.equal(listed.current, '1.1.0');
  assert.equal(listed.datasets.length, 1);
  assert.equal(listed.datasets[0].sampleCount, 30);
  assert.match(listed.datasets[0].datasetHash, /^sha256:[0-9a-f]{64}$/);
  assert.equal(listed.datasets[0].categories['formula'], 4);
  assert.ok(listed.datasets[0].changelog.length >= 1);

  const detail = await call(getDatasetGET, req('GET', '/api/bench/datasets/1.1.0'), params('1.1.0'));
  assert.equal(detail.status, 200);
  const det = await body(detail);
  assert.equal(det.dataset.samples.length, 30);
  assert.equal(det.dataset.samples.filter((s: any) => Array.isArray(s.expected.formulaVariables)).length, 5);

  const missing = await call(getDatasetGET, req('GET', '/api/bench/datasets/9.9.9'), params('9.9.9'));
  assert.equal(missing.status, 404);
  assert.equal((await body(missing)).code, 'dataset_not_found');
});

test('#372-P3 API-02 非法配置/非法 runId/路径穿越/畸形 JSON 全部结构化 400，不产生任何运行', async () => {
  const cases: Array<{ body?: unknown; raw?: string; code: string }> = [
    { body: {}, code: 'invalid_config' },
    { body: { model: 'mock-a', provider: 'openai' }, code: 'invalid_config' },
    { body: { model: 'mock-a', params: { temperature: -0.1 } }, code: 'invalid_config' },
    { body: { model: 'mock-a', params: { numCtx: 999999 } }, code: 'invalid_config' },
    { body: { model: 'mock-a', params: { topP: 1.5 } }, code: 'invalid_config' },
    { body: { model: 'mock-a', params: { unknownParam: 1 } }, code: 'invalid_config' },
    { body: { model: 'mock-a', params: { seed: 1.5 } }, code: 'invalid_config' },
    { body: { model: 'mock-a', datasetVersion: '9.9.9' }, code: 'invalid_dataset' },
    { body: { model: 'mock-a', runId: '../evil' }, code: 'invalid_run_id' },
    { body: { model: 'mock-a', runId: 'a/b' }, code: 'invalid_run_id' },
    { body: { model: 'mock-a', baseUrl: 'https://api.openai.com' }, code: 'invalid_base_url' },
    { body: { model: 'mock-a', baseUrl: 'http://192.168.1.10:11434' }, code: 'invalid_base_url' },
    { body: { model: 'mock-a', repeats: 2 }, code: 'invalid_repeats' },
    { body: { model: 'mock-a', promptTemplate: '没有占位符' }, code: 'invalid_config' },
    { body: { model: 'mock-a', cacheState: 'hot' }, code: 'invalid_config' },
    { raw: '{bad json', code: 'invalid_request' },
  ];
  for (const item of cases) {
    const res = await call(startRunPOST, req('POST', '/api/bench/runs', item.body, item.raw));
    assert.equal(res.status, 400, JSON.stringify(item.body ?? item.raw));
    const payload = await body(res);
    assert.equal(payload.code, item.code, JSON.stringify(item.body ?? item.raw));
    assert.ok(typeof payload.error === 'string' && payload.error.length > 0);
  }
  assert.equal(existsSync(join(storageDir, 'runs')), false, '非法请求不得落任何 run 目录');
  assert.equal(mockRequests, 0, '非法请求不得触发任何上游调用');

  const badId = await call(getRunGET, req('GET', '/api/bench/runs/bad..id'), params('..'));
  assert.equal(badId.status, 400);
  assert.equal((await body(badId)).code, 'invalid_run_id');
  const notFound = await call(getRunGET, req('GET', '/api/bench/runs/run-missing'), params('run-missing'));
  assert.equal(notFound.status, 404);
  assert.equal((await body(notFound)).code, 'run_not_found');
});

let runAManifest: RunManifest;
let runAReport: RunReport;
let runAResults: SampleResult[];

test('#372-P3 API-03 创建运行 202 → 轮询 completed → json/md 报告一致并落盘；重复 runId 409', async () => {
  mockMode = 'fast';
  const created = await call(startRunPOST, req('POST', '/api/bench/runs', {
    model: 'mock-a', baseUrl: mockUrl, runId: 'qa-api-run-a', params: { timeoutMs: 5000, seed: 42 },
  }));
  assert.equal(created.status, 202);
  const started = await body(created);
  assert.equal(started.runId, 'qa-api-run-a');
  assert.equal(started.status, 'running');
  assert.equal(started.statusUrl, '/api/bench/runs/qa-api-run-a');

  const finished = await waitFor(async () => {
    const res = await call(getRunGET, req('GET', '/api/bench/runs/qa-api-run-a'), params('qa-api-run-a'));
    const payload = await body(res);
    return payload.status === 'completed' ? payload : null;
  }, 20000, 'run-a completed');
  assert.equal(finished.active, false);
  assert.equal(finished.resultsCount, 30);
  assert.equal(finished.report.status, 'completed');
  assert.equal(finished.report.evaluators.human.status, 'not-run');
  assert.ok(['fail', 'inconclusive'].includes(finished.report.gate.verdict), '夹具输出不应被判 pass');
  assert.equal(mockRequests, 20, '固定 30 条中 10 条校准金标不调用模型');

  const jsonRes = await call(reportGET, req('GET', '/api/bench/runs/qa-api-run-a/report'), params('qa-api-run-a'));
  assert.equal(jsonRes.status, 200);
  assert.match(jsonRes.headers.get('content-type') ?? '', /application\/json/);
  const reportJson = await body(jsonRes);
  assert.deepEqual(reportJson, finished.report);
  const mdRes = await call(reportGET, req('GET', '/api/bench/runs/qa-api-run-a/report?format=md'), params('qa-api-run-a'));
  assert.equal(mdRes.status, 200);
  assert.match(mdRes.headers.get('content-type') ?? '', /text\/markdown/);
  assert.equal(mdRes.headers.get('x-bench-gate-verdict'), reportJson.gate.verdict);
  const md = await mdRes.text();
  assert.match(md, /# 基准报告 · qa-api-run-a/);
  assert.match(md, new RegExp(`门禁结论：\\*\\*${reportJson.gate.verdict}\\*\\*`));
  assert.equal(md, reportToMarkdown(reportJson), 'md 与 json 同口径');
  assert.equal(reportJson.metrics.structurePassRate.by, 'rule');
  assert.equal(reportJson.metrics.resources.costUsd, 'unknown');

  const badFormat = await call(reportGET, req('GET', '/api/bench/runs/qa-api-run-a/report?format=xml'), params('qa-api-run-a'));
  assert.equal(badFormat.status, 400);
  assert.equal((await body(badFormat)).code, 'invalid_format');

  const dir = join(storageDir, 'runs', 'qa-api-run-a');
  for (const file of ['manifest.json', 'results.jsonl', 'report.json', 'report.md']) {
    assert.ok(existsSync(join(dir, file)), `缺少落盘文件 ${file}`);
  }
  runAManifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as RunManifest;
  runAReport = JSON.parse(readFileSync(join(dir, 'report.json'), 'utf8')) as RunReport;
  runAResults = readFileSync(join(dir, 'results.jsonl'), 'utf8').split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line) as SampleResult);
  assert.equal(runAManifest.status, 'completed');
  assert.equal(runAManifest.config.model, 'mock-a');
  assert.equal(runAManifest.config.params.seed, 42);
  assert.equal(runAManifest.config.provider, 'ollama-local');
  assert.equal(runAResults.length, 30);
  assert.equal(new Set(runAResults.map(r => r.sampleId)).size, 30);
  assert.deepEqual(runAReport, reportJson);

  const dup = await call(startRunPOST, req('POST', '/api/bench/runs', { model: 'mock-a', baseUrl: mockUrl, runId: 'qa-api-run-a' }));
  assert.equal(dup.status, 409);
  assert.equal((await body(dup)).code, 'run_exists');

  const listRes = await call(listRunsGET, req('GET', '/api/bench/runs'));
  assert.equal(listRes.status, 200);
  const listed = await body(listRes);
  assert.equal(listed.runs.length, 1);
  assert.equal(listed.runs[0].runId, 'qa-api-run-a');
  assert.equal(listed.runs[0].gateVerdict, runAReport.gate.verdict);
  assert.equal(listed.runs[0].active, false);
});

test('#372-P3 API-04 取消：停止后续样本、保留已完成结果、标 cancelled 且报告不参与通过；非执行中取消 409', async () => {
  mockMode = 'slow';
  const before = mockRequests;
  const created = await call(startRunPOST, req('POST', '/api/bench/runs', {
    model: 'mock-slow', baseUrl: mockUrl, runId: 'qa-api-cancel', params: { timeoutMs: 8000, seed: 1 },
  }));
  assert.equal(created.status, 202);
  const midway = await waitFor(async () => {
    const s = await getBenchRunStatus('qa-api-cancel');
    return s.status === 'running' && s.progress && s.progress.completed >= 2 ? s : null;
  }, 10000, 'cancel run progress >= 2');
  assert.ok(midway.progress!.total === 30);

  const cancelled = await call(cancelRunPOST, req('POST', '/api/bench/runs/qa-api-cancel/cancel'), params('qa-api-cancel'));
  assert.equal(cancelled.status, 200);
  const cancelBody = await body(cancelled);
  assert.equal(cancelBody.ok, true);
  assert.equal(cancelBody.status, 'cancelled');
  assert.ok(cancelBody.completedSamples >= 2 && cancelBody.completedSamples < 30, `已完成样本应保留且未跑完（实际 ${cancelBody.completedSamples}）`);
  const afterCancel = await getBenchRunStatus('qa-api-cancel');
  assert.equal(afterCancel.status, 'cancelled');
  assert.equal(afterCancel.active, false);
  assert.equal(afterCancel.resumable, true);
  assert.equal(afterCancel.report!.status, 'cancelled');
  assert.notEqual(afterCancel.report!.gate.verdict, 'pass');
  assert.ok(afterCancel.report!.gate.inconclusive.some(i => i.metric === 'runStatus' && i.reason.includes('取消')));
  assert.equal(afterCancel.resultsCount, cancelBody.completedSamples);
  assert.ok(mockRequests - before < 20, '取消后不得继续调用后续样本');
  const manifestOnDisk = JSON.parse(readFileSync(join(storageDir, 'runs', 'qa-api-cancel', 'manifest.json'), 'utf8')) as RunManifest;
  assert.equal(manifestOnDisk.status, 'cancelled');
  assert.ok(manifestOnDisk.endedAt);

  const again = await call(cancelRunPOST, req('POST', '/api/bench/runs/qa-api-cancel/cancel'), params('qa-api-cancel'));
  assert.equal(again.status, 409);
  assert.equal((await body(again)).code, 'run_not_active');
  const unknown = await call(cancelRunPOST, req('POST', '/api/bench/runs/run-nope/cancel'), params('run-nope'));
  assert.equal(unknown.status, 404);
  assert.equal((await body(unknown)).code, 'run_not_found');
});

test('#372-P3 API-05 续跑（取消后）：同配置同数据集跳过已完成样本、不重复计样本，跑完 30/30 completed', async () => {
  const cancelledDir = join(storageDir, 'runs', 'qa-api-cancel');
  const partialResults = readFileSync(join(cancelledDir, 'results.jsonl'), 'utf8').split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l) as SampleResult);
  const partialIds = new Set(partialResults.map(r => r.sampleId));
  assert.ok(partialIds.size >= 2 && partialIds.size < 30);

  mockMode = 'fast';
  const before = mockRequests;
  const resumed = await call(resumeRunPOST, req('POST', '/api/bench/runs/qa-api-cancel/resume', { baseUrl: mockUrl }), params('qa-api-cancel'));
  assert.equal(resumed.status, 202);
  const resumedBody = await body(resumed);
  assert.equal(resumedBody.status, 'running');
  assert.equal(resumedBody.resumedFrom, 'cancelled');

  const finished = await waitFor(async () => {
    const res = await call(getRunGET, req('GET', '/api/bench/runs/qa-api-cancel'), params('qa-api-cancel'));
    const payload = await body(res);
    return payload.status === 'completed' ? payload : null;
  }, 20000, 'resumed run completed');
  assert.equal(finished.resultsCount, 30, '总计仍为 30 条，不重复计样本');
  assert.equal(finished.manifest.status, 'completed');
  assert.equal(finished.report.status, 'completed');
  const fullResults = readFileSync(join(cancelledDir, 'results.jsonl'), 'utf8').split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l) as SampleResult);
  assert.equal(fullResults.length, 30);
  assert.equal(new Set(fullResults.map(r => r.sampleId)).size, 30);
  const datasetIds = freshDatasetV1().samples.map(s => s.sampleId);
  assert.deepEqual(fullResults.map(r => r.sampleId), datasetIds, '结果顺序与数据集一致');
  const requestsDuringResume = mockRequests - before;
  assert.ok(requestsDuringResume > 0 && requestsDuringResume < 20, `续跑只请求剩余生成样本（实际 ${requestsDuringResume} 次，已完成 ${partialIds.size} 条被复用）`);
  // 已完成的样本结果原样保留（outputText/outputHash 与取消前一致）
  for (const old of partialResults) {
    const now = fullResults.find(r => r.sampleId === old.sampleId)!;
    assert.deepEqual(now, old, `已完成样本 ${old.sampleId} 应原样复用`);
  }
});

test('#372-P3 API-06 中断检测与续跑：磁盘 running 无进程任务 → interrupted；可续跑；completed 不可再续跑', async () => {
  mockMode = 'fast';
  const created = await call(startRunPOST, req('POST', '/api/bench/runs', { model: 'mock-b', baseUrl: mockUrl, runId: 'qa-api-run-b' }));
  assert.equal(created.status, 202);
  await waitFor(async () => {
    const s = await getBenchRunStatus('qa-api-run-b');
    return s.status === 'completed' ? s : null;
  }, 15000, 'run-b completed');
  assert.equal(existsSync(join(storageDir, 'runs', 'qa-api-run-b', 'manifest.json')), true);

  // 模拟进程重启：磁盘 manifest 停在 running（endedAt=null），进程内无任务
  const manifestPath = join(storageDir, 'runs', 'qa-api-run-b', 'manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as RunManifest;
  writeFileSync(manifestPath, `${JSON.stringify({ ...manifest, status: 'running', endedAt: null }, null, 2)}\n`, 'utf8');
  const probe = await call(getRunGET, req('GET', '/api/bench/runs/qa-api-run-b'), params('qa-api-run-b'));
  assert.equal(probe.status, 200);
  const probed = await body(probe);
  assert.equal(probed.status, 'interrupted');
  assert.equal(probed.active, false);
  assert.equal(probed.resumable, true);
  const listAfter = await body(await call(listRunsGET, req('GET', '/api/bench/runs')));
  assert.equal(listAfter.runs.find((r: any) => r.runId === 'qa-api-run-b').status, 'interrupted');

  const before = mockRequests;
  const resumed = await call(resumeRunPOST, req('POST', '/api/bench/runs/qa-api-run-b/resume', { baseUrl: mockUrl }), params('qa-api-run-b'));
  assert.equal(resumed.status, 202);
  assert.equal((await body(resumed)).resumedFrom, 'interrupted');
  const finished = await waitFor(async () => {
    const s = await getBenchRunStatus('qa-api-run-b');
    return s.status === 'completed' ? s : null;
  }, 15000, 'run-b resumed completed');
  assert.equal(finished.resultsCount, 30);
  assert.equal(mockRequests - before, 0, '30 条均已完成：续跑不重复调用模型');

  const again = await call(resumeRunPOST, req('POST', '/api/bench/runs/qa-api-run-b/resume', { baseUrl: mockUrl }), params('qa-api-run-b'));
  assert.equal(again.status, 409);
  assert.equal((await body(again)).code, 'run_not_resumable');
  const unknown = await call(resumeRunPOST, req('POST', '/api/bench/runs/run-unknown/resume', {}), params('run-unknown'));
  assert.equal(unknown.status, 404);
  assert.equal((await body(unknown)).code, 'run_not_found');
});

test('#372-P3 API-07 对比端点：同 datasetHash 可对比且纯计算不落盘；未知 run 404；参数/数据集不一致被拒', async () => {
  const res = await call(comparePOST, req('POST', '/api/bench/compare', { baselineRunId: 'qa-api-run-a', candidateRunIds: ['qa-api-run-b'] }));
  assert.equal(res.status, 200);
  const payload = await body(res);
  assert.equal(payload.comparison.baseline.runId, 'qa-api-run-a');
  assert.equal(payload.comparison.candidates.length, 1);
  assert.equal(payload.comparison.candidates[0].runId, 'qa-api-run-b');
  assert.equal(payload.comparison.datasetHash, runAReport.datasetHash);
  assert.ok(['same', 'improved', 'regressed', 'mixed', 'inconclusive'].includes(payload.comparison.verdict));
  assert.ok(payload.comparison.candidates[0].configDelta.changes.model.changed, 'mock-a vs mock-b 模型差异应如实记录');
  assert.match(payload.markdown, /qa-api-run-b/);
  assert.equal(existsSync(join(storageDir, 'comparisons')), false, '对比为纯计算，不产生落盘副作用');
  const cliCompare = await runCli(['compare', 'qa-api-run-a', 'qa-api-run-b', '--json'], { stdout: () => {}, stderr: () => {} });
  assert.equal(cliCompare, payload.comparison.verdict === 'regressed' ? 1 : payload.comparison.verdict === 'inconclusive' ? 2 : 0);

  for (const [badBody, status, code] of [
    [{ baselineRunId: 'qa-api-run-a', candidateRunIds: [] }, 400, 'invalid_compare'],
    [{ baselineRunId: 'qa-api-run-a', candidateRunIds: ['qa-api-run-a'] }, 400, 'invalid_compare'],
    [{ baselineRunId: 'qa-api-run-a', candidateRunIds: ['qa-api-run-b', 'qa-api-run-b'] }, 400, 'invalid_compare'],
    [{ baselineRunId: 'qa-api-run-a' }, 400, 'invalid_compare'],
    [{ baselineRunId: 'qa-api-run-a', candidateRunIds: ['run-missing'] }, 404, 'run_not_found'],
  ] as const) {
    const r = await call(comparePOST, req('POST', '/api/bench/compare', badBody));
    assert.equal(r.status, status, JSON.stringify(badBody));
    assert.equal((await body(r)).code, code);
  }
  // 数据集哈希不一致的候选（改写副本）→ 409 dataset_mismatch
  const srcDir = join(storageDir, 'runs', 'qa-api-run-b');
  const wrongDir = join(storageDir, 'runs', 'qa-api-run-wrong-ds');
  mkdirSync(wrongDir, { recursive: true });
  for (const file of ['results.jsonl', 'report.md']) writeFileSync(join(wrongDir, file), readFileSync(join(srcDir, file), 'utf8'), 'utf8');
  const wrongManifest = JSON.parse(readFileSync(join(srcDir, 'manifest.json'), 'utf8')) as RunManifest;
  const wrongReport = JSON.parse(readFileSync(join(srcDir, 'report.json'), 'utf8')) as RunReport;
  const fakeHash = `sha256:${'0'.repeat(64)}`;
  writeFileSync(join(wrongDir, 'manifest.json'), JSON.stringify({ ...wrongManifest, runId: 'qa-api-run-wrong-ds', datasetHash: fakeHash }, null, 2), 'utf8');
  writeFileSync(join(wrongDir, 'report.json'), JSON.stringify({ ...wrongReport, runId: 'qa-api-run-wrong-ds', datasetHash: fakeHash }, null, 2), 'utf8');
  const mismatch = await call(comparePOST, req('POST', '/api/bench/compare', { baselineRunId: 'qa-api-run-a', candidateRunIds: ['qa-api-run-wrong-ds'] }));
  assert.equal(mismatch.status, 409);
  assert.equal((await body(mismatch)).code, 'dataset_mismatch');
});

test('#372-P3 API-08 阈值表 PUT/GET：版本化落盘、未知键/越界/非法版本 400、未知版本 404', async () => {
  const bad = [
    [{ thresholds: { structurePassRateMin: 0.9 } }, 'invalid_gate'],
    [{ version: 'qa-bad', thresholds: {} }, 'invalid_gate'],
    [{ version: 'qa-bad', thresholds: { foo: 1 } }, 'invalid_gate'],
    [{ version: 'qa-bad', thresholds: { structurePassRateMin: 1.5 } }, 'invalid_gate'],
    [{ version: 'qa-bad', thresholds: { latencyP95MaxMs: 0 } }, 'invalid_gate'],
    [{ version: '../evil', thresholds: { sourceFidelityMin: 0.9 } }, 'invalid_gate'],
  ] as const;
  for (const [b, code] of bad) {
    const r = await call(gatesPUT, req('PUT', '/api/bench/gates', b));
    assert.equal(r.status, 400, JSON.stringify(b));
    assert.equal((await body(r)).code, code);
  }
  const saved = await call(gatesPUT, req('PUT', '/api/bench/gates', { version: 'qa-human-gate', thresholds: { humanReviewMinCoverage: 1, conflictThreshold: 1 } }));
  assert.equal(saved.status, 200);
  const stored = await body(saved);
  assert.equal(stored.gateVersion, 'qa-human-gate');
  assert.equal(stored.thresholds.humanReviewMinCoverage, 1);
  assert.equal(stored.thresholds.structurePassRateMin, DEFAULT_THRESHOLDS.structurePassRateMin, '未指定项合并默认阈值');
  assert.equal(JSON.parse(readFileSync(join(storageDir, 'gates', 'qa-human-gate.json'), 'utf8')).thresholds.humanReviewMinCoverage, 1);

  const one = await body(await call(gatesGET, req('GET', '/api/bench/gates?version=qa-human-gate')));
  assert.equal(one.gateVersion, 'qa-human-gate');
  const all = await body(await call(gatesGET, req('GET', '/api/bench/gates')));
  assert.equal(all.defaultGateVersion, '1.0.0');
  assert.ok(all.versions.some((g: any) => g.gateVersion === 'qa-human-gate'));
  assert.ok(all.versions.some((g: any) => g.gateVersion === '1.0.0' && g.updatedAt === 'builtin'));
  const missing = await call(gatesGET, req('GET', '/api/bench/gates?version=no-such-gate'));
  assert.equal(missing.status, 404);
  assert.equal((await body(missing)).code, 'gate_not_found');
});

test('#372-P3 API-09 人工评分写入：校验/重复/模型裁判 promptHash；落盘后重算报告，复核门 pending_review 不报 pass', async () => {
  // 合成一条规则层全部达标的已落盘 run（复用 mock run 的 30 条结果，仅把生成样本规则结果改为达标），用于精确验证人工复核门。
  const dir = join(storageDir, 'runs', 'qa-api-human');
  mkdirSync(dir, { recursive: true });
  const syntheticResults: SampleResult[] = runAResults.map(r => r.kind === 'generation'
    ? {
        ...r, status: 'ok', unknowns: [], error: null,
        rules: {
          outputLength: 500, structurePass: true, jsonParsed: true, jsonMissingKeys: [],
          mustIncludeTotal: 3, mustIncludeHit: 3, missing: [], forbiddenFound: [],
          sourceFidelity: 1, omissionRate: 0, tooLong: false, tooShort: false, violations: [],
        },
      }
    : r);
  const syntheticManifest: RunManifest = {
    ...runAManifest, runId: 'qa-api-human', status: 'completed', endedAt: runAManifest.endedAt,
    config: { ...runAManifest.config, configId: 'qa-human-config', model: 'mock-human' },
  };
  const thresholds: GateThresholds = { ...DEFAULT_THRESHOLDS, humanReviewMinCoverage: 1 };
  const syntheticReport = buildReport(syntheticManifest, syntheticResults, thresholds, 'qa-human-gate');
  assert.equal(syntheticReport.gate.verdict, 'inconclusive');
  assert.ok(syntheticReport.gate.inconclusive.some(i => i.reason.includes('pending_review')));
  await writeAtomicJson(join(dir, 'manifest.json'), syntheticManifest);
  await writeAtomic(join(dir, 'results.jsonl'), `${syntheticResults.map(r => JSON.stringify(r)).join('\n')}\n`);
  await writeAtomicJson(join(dir, 'report.json'), syntheticReport);
  await writeAtomic(join(dir, 'report.md'), reportToMarkdown(syntheticReport));

  const detail = await body(await call(getRunGET, req('GET', '/api/bench/runs/qa-api-human'), params('qa-api-human')));
  assert.equal(detail.report.gate.verdict, 'inconclusive');
  assert.ok(detail.report.gate.inconclusive.some((i: any) => i.metric === 'humanReviewCoverage' && i.reason.includes('pending_review')));

  // 1) 一条有效人工评分 → 报告重算：覆盖 1/30 不足，仍 inconclusive/pending_review
  const first = await call(ratingsPOST, req('POST', '/api/bench/ratings', {
    runId: 'qa-api-human', sampleId: 'td-004',
    evaluator: { kind: 'human', id: 'rater-a' },
    scores: { fidelity: 5, omission: 5, readability: 5 },
    note: 'QA 夹具评分',
  }));
  assert.equal(first.status, 201);
  const firstBody = await body(first);
  assert.equal(firstBody.ok, true);
  assert.equal(firstBody.rating.runId, 'qa-api-human');
  assert.ok(firstBody.rating.ratingId);
  assert.equal(firstBody.evaluators.human.status, 'rated');
  assert.equal(firstBody.evaluators.model.status, 'not-run');
  assert.equal(firstBody.review.humanRatedSamples, 1);
  assert.equal(firstBody.review.totalHumanRatings, 1);
  assert.equal(firstBody.gate.verdict, 'inconclusive', '复核覆盖不足不得报 pass');
  assert.ok(firstBody.gate.inconclusive.some((i: any) => i.metric === 'humanReviewCoverage' && i.reason.includes('pending_review')));
  assert.ok(existsSync(join(storageDir, 'ratings', 'qa-api-human.json')));
  const persistedReport = JSON.parse(readFileSync(join(dir, 'report.json'), 'utf8')) as RunReport;
  assert.equal(persistedReport.evaluators.human.status, 'rated');
  assert.equal(persistedReport.gate.verdict, 'inconclusive');

  // 2) 重复评分 / 越界分 / 缺 promptHash / 未知样本 / 未知 run / 缺 runId
  const dup = await call(ratingsPOST, req('POST', '/api/bench/ratings', {
    runId: 'qa-api-human', sampleId: 'td-004', evaluator: { kind: 'human', id: 'rater-a' }, scores: { fidelity: 4 },
  }));
  assert.equal(dup.status, 409);
  assert.equal((await body(dup)).code, 'rating_duplicate');
  for (const [badBody, status, code] of [
    [{ runId: 'qa-api-human', sampleId: 'td-004', evaluator: { kind: 'human', id: 'rater-x' }, scores: { fidelity: 9 } }, 400, 'invalid_rating'],
    [{ runId: 'qa-api-human', sampleId: 'td-004', evaluator: { kind: 'model', id: 'judge-1' }, scores: { fidelity: 4 } }, 400, 'invalid_rating'],
    [{ runId: 'qa-api-human', sampleId: 'no-such-sample', evaluator: { kind: 'human', id: 'rater-x' }, scores: { fidelity: 4 } }, 400, 'invalid_rating'],
    [{ runId: 'qa-api-human', sampleId: 'td-004', evaluator: { kind: 'rule', id: 'r' }, scores: { fidelity: 4 } }, 400, 'invalid_rating'],
    [{ runId: 'qa-api-human', sampleId: 'td-004', evaluator: { kind: 'human', id: 'rater-x' }, scores: {} }, 400, 'invalid_rating'],
    [{ runId: 'qa-api-human', sampleId: 'td-004', evaluator: { kind: 'human', id: 'rater-x' }, scores: { fidelity: null } }, 400, 'invalid_rating'],
    [{ runId: 'run-missing', sampleId: 'td-004', evaluator: { kind: 'human', id: 'rater-x' }, scores: { fidelity: 4 } }, 404, 'run_not_found'],
    [{ sampleId: 'td-004', evaluator: { kind: 'human', id: 'rater-x' }, scores: { fidelity: 4 } }, 400, 'invalid_rating'],
  ] as const) {
    const r = await call(ratingsPOST, req('POST', '/api/bench/ratings', badBody));
    assert.equal(r.status, status, JSON.stringify(badBody));
    assert.equal((await body(r)).code, code, JSON.stringify(badBody));
  }
  const badJson = await call(ratingsPOST, req('POST', '/api/bench/ratings', undefined, '{nope'));
  assert.equal(badJson.status, 400);
  assert.equal((await body(badJson)).code, 'invalid_request');

  // 3) 模型裁判带 promptHash：单独聚合、不污染人工复核
  const modelRating = await call(ratingsPOST, req('POST', '/api/bench/ratings', {
    runId: 'qa-api-human', sampleId: 'td-004',
    evaluator: { kind: 'model', id: 'judge-1', version: '1', promptHash: 'sha256:judge' },
    scores: { fidelity: 3, omission: null },
  }));
  assert.equal(modelRating.status, 201);
  const mrBody = await body(modelRating);
  assert.equal(mrBody.evaluators.model.status, 'rated');
  assert.equal(mrBody.modelEval.totalModelRatings, 1);
  assert.equal(mrBody.modelEval.unknownScores, 1, 'null 分记 unknown 不折 0');
  assert.equal(mrBody.review.totalHumanRatings, 1, '模型裁判不混入人工评分');
  assert.equal(mrBody.review.humanCoverage, 1 / 30);

  // 4) 补齐全部 30 条人工评分（rater-a）→ 覆盖 30/30、无争议 → pass
  const dataset = freshDatasetV1();
  for (const sample of dataset.samples) {
    if (sample.sampleId === 'td-004') continue;
    const done = await recordBenchRating({ runId: 'qa-api-human', sampleId: sample.sampleId, evaluator: { kind: 'human', id: 'rater-a' }, scores: { fidelity: 5, omission: 5, readability: 5 } });
    assert.equal(done.rating.runId, 'qa-api-human');
  }
  const full = await getBenchReport('qa-api-human', 'json');
  assert.equal(full.report.review!.humanCoverage, 1);
  assert.equal(full.report.review!.humanRatedSamples, 30);
  assert.equal(full.report.review!.disputedSamples.length, 0);
  assert.equal(full.report.gate.verdict, 'pass', '人工覆盖补齐且规则层达标 → pass');

  // 5) 第二名评审给出分歧分（差 4 > 阈值 1）→ conflict + disputedSamples → 回到 inconclusive/pending_review
  const conflict = await call(ratingsPOST, req('POST', '/api/bench/ratings', {
    runId: 'qa-api-human', sampleId: 'td-004',
    evaluator: { kind: 'human', id: 'rater-b' },
    scores: { fidelity: 1, omission: 5, readability: 5 },
  }));
  assert.equal(conflict.status, 201);
  const cBody = await body(conflict);
  assert.ok(cBody.review.disputedSamples.includes('td-004'));
  assert.ok(cBody.review.conflicts.some((c: any) => c.sampleId === 'td-004' && c.dimension === 'fidelity' && c.resolved === false));
  assert.equal(cBody.gate.verdict, 'inconclusive');
  assert.ok(cBody.gate.inconclusive.some((i: any) => i.metric === 'humanReviewDisputes' && i.reason.includes('td-004') && i.reason.includes('pending_review')));
  assert.equal(cBody.gate.passed, false);

  const listed = await body(await call(ratingsGET, req('GET', '/api/bench/ratings?runId=qa-api-human')));
  assert.equal(listed.ratings.length, 32, '30 条 rater-a + 1 条 rater-b + 1 条模型裁判');
  const noRunId = await call(ratingsGET, req('GET', '/api/bench/ratings'));
  assert.equal(noRunId.status, 400);
  assert.equal((await body(noRunId)).code, 'invalid_request');
  const reportAfter = await getBenchReport('qa-api-human', 'md');
  assert.match(reportAfter.markdown, /## 人工复核/);
  assert.match(reportAfter.markdown, /未仲裁争议样本：td-004/);
});

test('#372-P3 API-10 CLI 同口径：runs/report/compare/run/datasets 输出与退出码 0/1/2/3', async () => {
  const capture = () => {
    const out: string[] = []; const err: string[] = [];
    return { out, err, io: { stdout: (line: string) => { out.push(line); }, stderr: (line: string) => { err.push(line); } } };
  };
  // datasets
  const ds = capture();
  assert.equal(await runCli(['datasets', '--json'], ds.io), 0);
  assert.equal(JSON.parse(ds.out.join('\n')).datasets[0].datasetVersion, '1.1.0');
  // runs --json
  const runs = capture();
  assert.equal(await runCli(['runs', '--json', '--storage', storageDir], runs.io), 0);
  const listed = JSON.parse(runs.out.join('\n'));
  assert.ok(listed.runs.some((r: any) => r.runId === 'qa-api-run-a' && r.status === 'completed'));
  assert.ok(listed.runs.some((r: any) => r.runId === 'qa-api-cancel' && r.status === 'completed'));
  // report --json / --md：退出码 = 门禁 0/1/2
  const expectedExit = exitCodeForVerdict(runAReport.gate.verdict);
  const repJson = capture();
  assert.equal(await runCli(['report', 'qa-api-run-a', '--json', '--storage', storageDir], repJson.io), expectedExit);
  const parsedReport = JSON.parse(repJson.out.join('\n'));
  assert.equal(parsedReport.runId, 'qa-api-run-a');
  assert.deepEqual(parsedReport.gate, runAReport.gate);
  assert.equal(parsedReport.metrics.structurePassRate.value, runAReport.metrics.structurePassRate.value, 'CLI 与 Web/CLI 同一份 report.json');
  const repMd = capture();
  assert.equal(await runCli(['report', 'qa-api-run-a', '--md', '--storage', storageDir], repMd.io), expectedExit);
  assert.match(repMd.out.join('\n'), /# 基准报告 · qa-api-run-a/);
  // compare
  const cmp = capture();
  const cmpExit = await runCli(['compare', 'qa-api-run-a', 'qa-api-run-b', '--json', '--storage', storageDir], cmp.io);
  const cmpJson = JSON.parse(cmp.out.join('\n'));
  assert.equal(cmpJson.baseline.runId, 'qa-api-run-a');
  assert.equal(cmpExit, cmpJson.verdict === 'regressed' ? 1 : cmpJson.verdict === 'inconclusive' ? 2 : 0);
  // run —— 真实走 CLI 起一次本地 mock 运行并等完成，输出与落盘一致
  const runCliOut = capture();
  const runExit = await runCli(['run', '--model', 'mock-cli', '--ollama', mockUrl, '--run-id', 'qa-api-cli-run', '--storage', storageDir, '--params', '{"seed":42,"timeoutMs":5000}', '--json'], runCliOut.io);
  assert.equal(runCliOut.err.length, 0, runCliOut.err.join('\n'));
  const cliReport = JSON.parse(runCliOut.out.join('\n'));
  assert.equal(cliReport.runId, 'qa-api-cli-run');
  assert.equal(cliReport.status, 'completed');
  assert.equal(runExit, exitCodeForVerdict(cliReport.gate.verdict));
  assert.ok(existsSync(join(storageDir, 'runs', 'qa-api-cli-run', 'report.json')));
  const viaService = await getBenchRunStatus('qa-api-cli-run');
  assert.equal(viaService.status, 'completed');
  assert.deepEqual(viaService.report, cliReport, 'CLI run 与 Web 读取同一份落盘报告');
  // 错误路径：退出码 3 + 结构化 code
  const badRun = capture();
  assert.equal(await runCli(['run', '--model', 'mock-cli', '--repeats', '2', '--json'], badRun.io), 3);
  assert.match(badRun.err.join('\n'), /invalid_repeats/);
  const badCmd = capture();
  assert.equal(await runCli(['nope'], badCmd.io), 3);
  const badReport = capture();
  assert.equal(await runCli(['report', 'run-missing', '--json', '--storage', storageDir], badReport.io), 3);
  assert.match(badReport.err.join('\n'), /run_not_found/);
  const unknownFlag = capture();
  assert.equal(await runCli(['runs', '--bogus'], unknownFlag.io), 3);
  assert.match(unknownFlag.err.join('\n'), /未知选项/);
  const help = capture();
  assert.equal(await runCli(['--help'], help.io), 0);
  assert.match(help.out.join('\n'), /bench:compare/);
});
