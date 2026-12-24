/**
 * #372 基准库 CLI（P3，离线本地链路）：与 Web API / MCP 共用 service/runner/compare 同一份 schema。
 * 用法（仓库根）：
 *   pnpm bench:run --model qwen3:4b [--dataset 1.1.0] [--prompt bench-zh-direct@1] [--seed 42]
 *                  [--cache-state cold|warm] [--repeats 1] [--run-id <id>] [--gate <version>]
 *                  [--ollama http://127.0.0.1:11434] [--storage <dir>] [--json]
 *   pnpm bench:report <runId> [--json|--md] [--storage <dir>]
 *   pnpm bench:compare <baselineRunId> <candidateRunId…> [--json] [--storage <dir>]
 *   pnpm bench:runs [--json] [--storage <dir>]
 *   pnpm bench:datasets [--json]
 * 退出码：#372 口径 — 0 pass/无退化，1 fail/退化，2 inconclusive/不完整/未授权判定，3 运行错误。
 */
import { pathToFileURL } from 'node:url';
import {
  BenchError, exitCodeForVerdict, getBenchReport, listBenchDatasets, listBenchRuns,
  startBenchRun, compareBenchRuns, listBenchGates, type ComparisonReport, type GateThresholds,
} from '../../src/lib/bench/index';

const EXIT_OK = 0;
const EXIT_FAIL = 1;
const EXIT_INCONCLUSIVE = 2;
const EXIT_ERROR = 3;

const VALUE_FLAGS = new Set([
  '--dataset', '--model', '--prompt', '--seed', '--cache-state', '--repeats', '--run-id', '--gate', '--ollama',
  '--storage', '--params', '--prompt-template', '--config-type', '--label', '--compare-id', '--format',
]);
const BOOL_FLAGS = new Set(['--json', '--md', '--help', '-h']);

type Parsed = { positionals: string[]; values: Record<string, string>; flags: Set<string>; error?: string };

function parseArgs(argv: string[]): Parsed {
  const parsed: Parsed = { positionals: [], values: {}, flags: new Set() };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token.startsWith('--')) {
      const [flag, inline] = token.includes('=') ? [token.slice(0, token.indexOf('=')), token.slice(token.indexOf('=') + 1)] : [token, undefined];
      if (BOOL_FLAGS.has(flag)) {
        parsed.flags.add(flag);
        continue;
      }
      if (!VALUE_FLAGS.has(flag)) {
        parsed.error = `未知选项：${flag}`;
        return parsed;
      }
      const value = inline !== undefined ? inline : argv[++i];
      if (value === undefined) {
        parsed.error = `选项 ${flag} 缺少取值`;
        return parsed;
      }
      parsed.values[flag] = value;
      continue;
    }
    if (token === '-h') { parsed.flags.add('--help'); continue; }
    parsed.positionals.push(token);
  }
  return parsed;
}

const HELP = [
  '知影质量基准库 CLI（#372）',
  '  bench:run       --model <本地模型> [--dataset 1.1.0] [--prompt id@version] [--seed 42] [--cache-state cold|warm]',
  '                  [--run-id <id>] [--gate <版本>] [--ollama <本机地址>] [--storage <目录>] [--json]',
  '  bench:report    <runId> [--json|--md] [--storage <目录>]           退出码 0 pass / 1 fail / 2 inconclusive',
  '  bench:compare   <基线 runId> <候选 runId…> [--json] [--storage <目录>]  退出码 0 无退化 / 1 退化 / 2 无法判定',
  '  bench:runs      [--json] [--storage <目录>]',
  '  bench:datasets  [--json]',
  '  bench:gates     [--json] [--storage <目录>]',
];

export type CliIo = { stdout?: (line: string) => void; stderr?: (line: string) => void };

function parseSeed(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!/^-?\d+$/.test(value.trim())) throw new BenchError(400, 'invalid_config', `--seed 必须是整数（实际 ${value}）`);
  return Number(value);
}

function compareExitCode(verdict: ComparisonReport['verdict']): number {
  if (verdict === 'improved' || verdict === 'same') return EXIT_OK;
  if (verdict === 'regressed') return EXIT_FAIL;
  return EXIT_INCONCLUSIVE;
}

export async function runCli(argv: string[], io: CliIo = {}): Promise<number> {
  const out = io.stdout ?? ((line: string) => { process.stdout.write(`${line}\n`); });
  const err = io.stderr ?? ((line: string) => { process.stderr.write(`${line}\n`); });
  const parsed = parseArgs(argv);
  if (parsed.flags.has('--help') || parsed.positionals.length === 0) {
    for (const line of HELP) out(line);
    return parsed.flags.has('--help') ? EXIT_OK : EXIT_ERROR;
  }
  if (parsed.error) {
    err(`参数错误：${parsed.error}`);
    return EXIT_ERROR;
  }
  const command = parsed.positionals[0];
  const rest = parsed.positionals.slice(1);
  const storageDir = parsed.values['--storage'];
  const asJson = parsed.flags.has('--json');
  try {
    if (command === 'run') {
      if (rest.length > 0) throw new BenchError(400, 'invalid_config', `run 不接受位置参数：${rest.join(' ')}`);
      const prompt = parsed.values['--prompt'];
      let promptId: string | undefined;
      let promptVersion: string | undefined;
      if (prompt !== undefined) {
        const at = prompt.lastIndexOf('@');
        if (at <= 0 || at === prompt.length - 1) throw new BenchError(400, 'invalid_config', '--prompt 必须形如 <id>@<version>');
        promptId = prompt.slice(0, at);
        promptVersion = prompt.slice(at + 1);
      }
      let params: Record<string, unknown> | undefined;
      if (parsed.values['--params'] !== undefined) {
        try { params = JSON.parse(parsed.values['--params']) as Record<string, unknown>; } catch { throw new BenchError(400, 'invalid_config', '--params 必须是合法 JSON 对象'); }
      }
      if (parsed.values['--seed'] !== undefined) {
        params = { ...(params ?? {}), seed: parseSeed(parsed.values['--seed']) };
      }
      const input = {
        model: parsed.values['--model'],
        ...(parsed.values['--dataset'] ? { datasetVersion: parsed.values['--dataset'] } : {}),
        ...(promptId ? { promptId } : {}),
        ...(promptVersion ? { promptVersion } : {}),
        ...(parsed.values['--prompt-template'] ? { promptTemplate: parsed.values['--prompt-template'] } : {}),
        ...(parsed.values['--config-type'] ? { configType: parsed.values['--config-type'] } : {}),
        ...(parsed.values['--label'] ? { label: parsed.values['--label'] } : {}),
        ...(parsed.values['--cache-state'] ? { cacheState: parsed.values['--cache-state'] } : {}),
        ...(parsed.values['--repeats'] !== undefined ? { repeats: Number(parsed.values['--repeats']) } : {}),
        ...(parsed.values['--run-id'] ? { runId: parsed.values['--run-id'] } : {}),
        ...(parsed.values['--gate'] ? { gateVersion: parsed.values['--gate'] } : {}),
        ...(parsed.values['--ollama'] ? { baseUrl: parsed.values['--ollama'] } : {}),
        ...(params !== undefined ? { params } : {}),
      };
      const started = await startBenchRun(input, storageDir ? { storageDir } : {});
      if (!asJson) out(`runId=${started.runId} status=running`);
      let artifacts;
      try {
        artifacts = await started.done;
      } catch (error) {
        err(`运行失败：${error instanceof Error ? error.message : String(error)}`);
        return EXIT_ERROR;
      }
      const report = artifacts.report;
      if (asJson) {
        out(JSON.stringify(report, null, 2));
      } else {
        out(`runId=${report.runId} status=${report.status} gate=${report.gate.verdict} dataset=${report.datasetVersion}`);
        out(`structurePassRate=${report.metrics.structurePassRate.value} sourceFidelity=${report.metrics.sourceFidelity.value} omissionRate=${report.metrics.omissionRate.value} knownErrorRecall=${report.metrics.knownErrorRecall.value} falseAlarmRate=${report.metrics.falseAlarmRate.value}`);
        out(`human=${report.evaluators.human.status} model=${report.evaluators.model.status} failures=${report.gate.failures.length} inconclusive=${report.gate.inconclusive.length}`);
      }
      return exitCodeForVerdict(report.gate.verdict);
    }
    if (command === 'report') {
      if (rest.length !== 1) throw new BenchError(400, 'invalid_request', '用法：bench:report <runId> [--json|--md]');
      const format = parsed.flags.has('--md') ? 'md' : 'json';
      const result = await getBenchReport(rest[0], format, storageDir);
      if (asJson || format === 'json') out(JSON.stringify(result.report, null, 2));
      else out(result.markdown);
      return exitCodeForVerdict(result.report.gate.verdict);
    }
    if (command === 'compare') {
      if (rest.length < 2) throw new BenchError(400, 'invalid_request', '用法：bench:compare <baselineRunId> <candidateRunId…>');
      const result = await compareBenchRuns({
        baselineRunId: rest[0],
        candidateRunIds: rest.slice(1),
        ...(parsed.values['--compare-id'] ? { compareId: parsed.values['--compare-id'] } : {}),
      }, storageDir);
      if (asJson || parsed.flags.has('--md')) out(asJson ? JSON.stringify(result.comparison, null, 2) : result.markdown);
      else out(result.markdown);
      return compareExitCode(result.comparison.verdict);
    }
    if (command === 'runs') {
      const result = await listBenchRuns(storageDir);
      if (asJson) out(JSON.stringify(result, null, 2));
      else {
        if (result.runs.length === 0) out('（暂无运行）');
        for (const run of result.runs) out(`${run.runId} status=${run.status} gate=${run.gateVerdict ?? 'unknown'} human=${run.humanReview ?? 'not-run'} model=${run.model} dataset=${run.datasetVersion} results=${run.resultsCount}`);
      }
      return EXIT_OK;
    }
    if (command === 'datasets') {
      const result = listBenchDatasets();
      if (asJson) out(JSON.stringify(result, null, 2));
      else for (const ds of result.datasets) out(`dataset ${ds.datasetVersion} samples=${ds.sampleCount} hash=${ds.datasetHash}`);
      return EXIT_OK;
    }
    if (command === 'gates') {
      const result = await listBenchGates(storageDir);
      if (asJson) out(JSON.stringify(result, null, 2));
      else for (const gate of result.versions) out(`gate ${gate.gateVersion} updatedAt=${gate.updatedAt} thresholds=${JSON.stringify(gate.thresholds as Partial<GateThresholds>)}`);
      return EXIT_OK;
    }
    throw new BenchError(400, 'invalid_request', `未知命令：${command}（可用：run / report / compare / runs / datasets / gates）`);
  } catch (error) {
    const code = error instanceof BenchError ? error.code : 'internal_error';
    const message = error instanceof Error ? error.message : String(error);
    if (asJson) err(JSON.stringify({ error: message, code }));
    else err(`错误[${code}]：${message}`);
    return EXIT_ERROR;
  }
}

const isDirectRun = process.argv[1] ? import.meta.url === pathToFileURL(process.argv[1]).href : false;
if (isDirectRun) {
  runCli(process.argv.slice(2)).then(code => { process.exitCode = code; }, error => { console.error(error); process.exitCode = EXIT_ERROR; });
}
