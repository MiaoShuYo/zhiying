/**
 * #372 P3 规则校准回放（零模型调用）：用已落盘的真实输出重新跑新规则，对比校准前后的逐样本判定。
 * 目的：向 Chief 证明「改动点 + 为什么这次不会再误判」，获批后才重跑模型。
 * 运行：pnpm exec tsx --tsconfig apps/web/tsconfig.json apps/web/scripts/bench/replay-rule-calibration.ts
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { datasetV1, evaluateRules, type SampleResult } from '../../src/lib/bench/index';

const RUNS_DIR = process.env.BENCH_RUNS_DIR ?? join(process.cwd(), 'data', 'benchmarks', 'runs');
const OUT_FILE = process.env.REPLAY_OUT ?? 'D:\\Project\\项目\\M2V\\data\\tmp\\v195-qa\\372\\rule-calibration-replay.json';
const RUN_IDS = ['run-ollama-qwen3-4b-instruct', 'run-ollama-qwen3-4b'];
const dataset = datasetV1;
const sampleById = new Map(dataset.samples.map(s => [s.sampleId, s]));

type RunReplay = { runId: string; before: { fidelity: number; omission: number; missingTokens: number; failedSamples: string[] }; after: { structurePassRate: number; fidelity: number; omission: number; missingTokens: number; knownErrorRecall: number; falseAlarmRate: number; failedSamples: string[]; passedSamples: string[] }; perSample: Array<{ sampleId: string; beforeMissing: string[]; afterMissing: string[]; changed: boolean }> };
const replays: RunReplay[] = [];

for (const runId of RUN_IDS) {
  const file = join(RUNS_DIR, runId, 'results.jsonl');
  if (!existsSync(file)) { console.log(`SKIP ${runId}（无 results.jsonl）`); continue; }
  const rows = readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line) as SampleResult);
  let beforeHit = 0; let beforeTotal = 0; let afterMissing = 0; let afterTotal = 0;
  let beforeFidelitySum = 0; let beforeOmissionSum = 0; let afterFidelitySum = 0; let afterOmissionSum = 0;
  let valid = 0; let structurePass = 0;
  let calTotal = 0; let calDetected = 0; let goodFlagged = 0;
  const beforeFailed: string[] = []; const afterFailed: string[] = []; const afterPassed: string[] = [];
  const perSample: RunReplay['perSample'] = [];
  for (const row of rows) {
    const sample = sampleById.get(row.sampleId);
    if (!sample) continue;
    if (row.kind === 'calibration') {
      const bad = evaluateRules(sample, sample.knownError!.badOutput);
      const good = evaluateRules(sample, sample.knownError!.goodOutput);
      calTotal += 1; if (bad.violations.length > 0) calDetected += 1; if (good.violations.length > 0) goodFlagged += 1;
      continue;
    }
    if (row.status !== 'ok' || row.rules === null) { afterFailed.push(row.sampleId); continue; }
    valid += 1;
    beforeTotal += row.rules.mustIncludeTotal; beforeHit += row.rules.mustIncludeHit;
    beforeFidelitySum += row.rules.sourceFidelity ?? 0; beforeOmissionSum += row.rules.omissionRate ?? 0;
    if (row.rules.missing.length > 0) beforeFailed.push(row.sampleId);
    const now = evaluateRules(sample, row.outputText ?? '');
    if (now.structurePass) structurePass += 1;
    afterFidelitySum += now.sourceFidelity ?? 0; afterOmissionSum += now.omissionRate ?? 0;
    afterTotal += now.mustIncludeTotal; afterMissing += now.missing.length;
    if (now.missing.length > 0 || !now.structurePass) afterFailed.push(row.sampleId); else afterPassed.push(row.sampleId);
    perSample.push({ sampleId: row.sampleId, beforeMissing: row.rules.missing, afterMissing: now.missing, changed: JSON.stringify(row.rules.missing) !== JSON.stringify(now.missing) });
  }
  // 与 report 同口径：sourceFidelity / omissionRate 为逐样本均值（macro）；另给缺失 token 计数
  const before = { fidelity: valid ? beforeFidelitySum / valid : 0, omission: valid ? beforeOmissionSum / valid : 0, missingTokens: beforeTotal - beforeHit, failedSamples: beforeFailed };
  const after = { structurePassRate: valid ? structurePass / valid : 0, fidelity: valid ? afterFidelitySum / valid : 0, omission: valid ? afterOmissionSum / valid : 0, missingTokens: afterMissing, knownErrorRecall: calTotal ? calDetected / calTotal : 0, falseAlarmRate: calTotal ? goodFlagged / calTotal : 0, failedSamples: afterFailed, passedSamples: afterPassed };
  replays.push({ runId, before: { fidelity: before.fidelity, omission: before.omission, missingTokens: before.missingTokens, failedSamples: before.failedSamples }, after, perSample });
  console.log(`=== ${runId}`);
  console.log(`BEFORE fidelity=${before.fidelity.toFixed(4)} omissionRate=${before.omission.toFixed(4)} missingTokens=${before.missingTokens} failed=${JSON.stringify(before.failedSamples)}`);
  console.log(`AFTER  structurePassRate=${after.structurePassRate} fidelity=${after.fidelity.toFixed(4)} omissionRate=${after.omission.toFixed(4)} missingTokens=${after.missingTokens} knownErrorRecall=${after.knownErrorRecall} falseAlarmRate=${after.falseAlarmRate}`);
  console.log(`AFTER  failed=${JSON.stringify(after.failedSamples)} passed=${JSON.stringify(afterPassed)}`);
  for (const p of perSample) if (p.changed) console.log(`  CHANGED ${p.sampleId}: beforeMissing=${JSON.stringify(p.beforeMissing)} → afterMissing=${JSON.stringify(p.afterMissing)}`);
}
writeFileSync(OUT_FILE, `${JSON.stringify({ generatedAt: new Date().toISOString(), modelCalls: 0, note: '规则校准回放：仅对已落盘真实输出重新评估，不调用模型', replays }, null, 2)}\n`, 'utf8');
console.log(`REPLAY_DONE no model calls; evidence=${OUT_FILE}`);
