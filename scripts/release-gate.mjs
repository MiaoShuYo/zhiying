#!/usr/bin/env node
/**
 * 发布门禁执行器（V1.9.3 · #423）。
 *
 * 读取版本化测试矩阵（scripts/release-gate.matrix.json），绑定分支/提交/产物 SHA-256/环境上下文，
 * 逐项执行并输出门禁报告（PASS/FAIL/SKIP/未测/人工项）。任一 blocking 项未 PASS 即退出码 1 阻断。
 *
 * 项类型：
 *   git            绑定分支（matrix.binding.requireBranch），记录 commit 与脏文件数
 *   sha256         产物存在性 + SHA-256 + release-info 版本一致性；--freeze-hashes 冻结哈希到矩阵
 *   http           GET 一个 JSON 端点并断言某路径的值（如 /api/health 的 ok === true）
 *   command        shell 命令，exit 0 才 PASS（可带 cwd / timeoutSeconds）；**exit 77 = SKIP**：
 *                   取输出中最后一条 `SKIP:` 标记行（无则取最后一条非空行）作为 reason 入报告，不阻断
 *   real-device    真实设备/人工执行：读证据文件 data/release-gate/evidence/<id>.json
 *   manual         同 real-device（报告中单独标注人工项）
 *   skip           显式跳过，必须带 reason，报告如实记录
 *
 * 用法：
 *   node scripts/release-gate.mjs                 # 全矩阵
 *   node scripts/release-gate.mjs --only a,b      # 只跑指定项（报告标记 partial）
 *   node scripts/release-gate.mjs --list          # 列出矩阵项
 *   node scripts/release-gate.mjs --freeze-hashes # 把当前产物哈希写回矩阵（发布冻结）
 *   node scripts/release-gate.mjs --strict-clean  # 工作区有未提交改动即阻断（发布时用）
 *   node scripts/release-gate.mjs --fail-fast     # 首个 blocking 失败即停止后续
 * 退出码：0=PASS  1=阻断  2=用法/矩阵错误
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_MATRIX = join(repoRoot, 'scripts', 'release-gate.matrix.json');
const REPORT_ROOT = join(repoRoot, 'data', 'release-gate');
const VALID_KINDS = new Set(['auto', 'real-device', 'manual', 'skip']);
const VALID_STATUSES = new Set(['pass', 'fail', 'skip', 'untested']);

function usage() {
  return [
    '用法：node scripts/release-gate.mjs [选项]',
    '',
    '  --matrix <path>    使用指定矩阵（默认 scripts/release-gate.matrix.json）',
    '  --only <ids>       只执行逗号分隔的项 id（报告标记 partial）',
    '  --list             列出矩阵项后退出',
    '  --freeze-hashes    将当前产物 SHA-256 写回矩阵（发布冻结）',
    '  --strict-clean     工作区存在未提交改动时阻断 bind-git（发布时用）',
    '  --fail-fast        首个 blocking 失败后停止执行后续项',
    '  --report-dir <dir> 报告输出目录（默认 data/release-gate/<时间戳>）',
    '  --help             显示本帮助',
    '',
    '退出码：0=PASS  1=阻断（存在 blocking 项未 PASS）  2=用法或矩阵错误',
  ].join('\n');
}

function fail2(message) {
  console.error(`门禁配置错误：${message}`);
  process.exit(2);
}

function parseArgs(argv) {
  const options = {
    matrix: DEFAULT_MATRIX,
    only: null,
    list: false,
    freezeHashes: false,
    strictClean: false,
    failFast: false,
    reportDir: null,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const valueOf = () => {
      const value = argv[++index];
      if (value === undefined) fail2(`${arg} 缺少值`);
      return value;
    };
    if (arg === '--help' || arg === '-h') { options.help = true; }
    else if (arg === '--list') options.list = true;
    else if (arg === '--freeze-hashes') options.freezeHashes = true;
    else if (arg === '--strict-clean') options.strictClean = true;
    else if (arg === '--fail-fast') options.failFast = true;
    else if (arg === '--matrix') options.matrix = resolve(repoRoot, valueOf());
    else if (arg === '--report-dir') options.reportDir = resolve(repoRoot, valueOf());
    else if (arg === '--only') options.only = new Set(valueOf().split(',').map(id => id.trim()).filter(Boolean));
    else fail2(`未知参数：${arg}（--help 查看用法）`);
  }
  return options;
}

function loadMatrix(path) {
  if (!existsSync(path)) fail2(`矩阵文件不存在：${path}`);
  let matrix;
  try {
    matrix = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    fail2(`矩阵不是合法 JSON：${error.message}`);
  }
  if (matrix.version !== 1) fail2(`矩阵 version 必须是 1，当前 ${matrix.version}`);
  if (!Array.isArray(matrix.items) || matrix.items.length === 0) fail2('矩阵 items 为空');
  const seen = new Set();
  for (const item of matrix.items) {
    if (!item.id || typeof item.id !== 'string') fail2('矩阵项缺少 id');
    if (seen.has(item.id)) fail2(`矩阵项 id 重复：${item.id}`);
    seen.add(item.id);
    if (!VALID_KINDS.has(item.kind)) fail2(`[${item.id}] kind 非法：${item.kind}`);
    if (typeof item.blocking !== 'boolean') fail2(`[${item.id}] 缺少 blocking 布尔值`);
    if (item.kind !== 'skip' && item.kind !== 'real-device' && item.kind !== 'manual' && !item.type && !item.command) {
      fail2(`[${item.id}] 缺少 type 或 command`);
    }
    if (item.type === 'http' && !item.url) fail2(`[${item.id}] http 项缺少 url`);
    if ((item.kind === 'real-device' || item.kind === 'manual') && !item.evidence) fail2(`[${item.id}] 缺少 evidence 路径`);
    if (item.kind === 'skip' && !item.reason) fail2(`[${item.id}] skip 项必须带 reason`);
  }
  return matrix;
}

function runSync(command, args) {
  try {
    const result = spawnSync(command, args, { cwd: repoRoot, encoding: 'utf8', windowsHide: true, timeout: 30_000 });
    return result.status === 0 ? String(result.stdout ?? '').trim() : '';
  } catch {
    return '';
  }
}

function collectContext(matrix, matrixPath) {
  const branch = runSync('git', ['rev-parse', '--abbrev-ref', 'HEAD']);
  const commit = runSync('git', ['rev-parse', 'HEAD']);
  const porcelain = runSync('git', ['status', '--porcelain']);
  const dirtyFiles = porcelain ? porcelain.split(/\r?\n/).filter(Boolean) : [];
  let ffmpeg = '';
  try {
    const probe = spawnSync('ffmpeg', ['-version'], { encoding: 'utf8', timeout: 10_000, windowsHide: true });
    ffmpeg = String(probe.stdout ?? '').split(/\r?\n/)[0] ?? '';
  } catch { /* 未安装 ffmpeg 也如实留空 */ }
  let releaseInfo = null;
  try {
    const info = matrix.binding?.artifacts?.find(artifact => artifact.id === 'release-info');
    releaseInfo = JSON.parse(readFileSync(resolve(repoRoot, info?.path ?? 'dist/release-info.json'), 'utf8'));
  } catch { /* 产物缺失由 sha256 项判定 */ }
  return {
    branch,
    commit,
    commitShort: commit ? commit.slice(0, 12) : 'unknown',
    dirtyFileCount: dirtyFiles.length,
    dirtySample: dirtyFiles.slice(0, 10),
    os: `${process.platform} ${process.release?.name ?? ''} ${process.arch}`,
    node: process.version,
    ffmpeg,
    matrixPath: relative(repoRoot, matrixPath).replace(/\\/g, '/'),
    matrixSha256: sha256File(matrixPath),
    release: matrix.release ?? 'unknown',
    releaseInfo: releaseInfo ? {
      version: releaseInfo.version ?? null,
      profile: releaseInfo.profile ?? null,
      createdAt: releaseInfo.createdAt ?? null,
      setupSha256: releaseInfo.setup?.sha256 ?? null,
      payloadSource: releaseInfo.payload?.source ?? null,
    } : null,
    collectedAt: new Date().toISOString(),
  };
}

function sha256File(path) {
  const fd = openSync(path, 'r');
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  let position = 0;
  try {
    while (true) {
      const bytesRead = readSync(fd, buffer, 0, buffer.length, position);
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
      position += bytesRead;
    }
    return hash.digest('hex');
  } finally {
    closeSync(fd);
  }
}

/** 目录聚合哈希：对相对路径排序后逐文件 "relpath:sha256" 汇总，改动任一文件即变化。 */
function sha256Path(path) {
  const stat = statSync(path);
  if (!stat.isDirectory()) return sha256File(path);
  const entries = [];
  const walk = dir => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else entries.push(full);
    }
  };
  walk(path);
  entries.sort();
  const aggregate = createHash('sha256');
  for (const file of entries) {
    aggregate.update(`${relative(path, file).replace(/\\/g, '/')}:
${sha256File(file)}
`);
  }
  return aggregate.digest('hex');
}

function runShell(command, { cwd = repoRoot, timeoutSeconds = 900, env = process.env } = {}) {
  return new Promise(done => {
    const started = Date.now();
    let output = '';
    let timedOut = false;
    let child;
    try {
      child = spawn(command, { cwd, shell: true, env, windowsHide: true });
    } catch (error) {
      done({ code: -1, timedOut: false, durationMs: 0, output: String(error) });
      return;
    }
    const cap = chunk => {
      output += chunk;
      if (output.length > 400_000) output = output.slice(-200_000);
    };
    child.stdout?.on('data', cap);
    child.stderr?.on('data', cap);
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch { /* 已退出 */ }
    }, timeoutSeconds * 1000);
    child.on('error', error => {
      clearTimeout(timer);
      done({ code: -1, timedOut, durationMs: Date.now() - started, output: `${output}\n${error.message}` });
    });
    child.on('close', code => {
      clearTimeout(timer);
      done({ code: code ?? -1, timedOut, durationMs: Date.now() - started, output });
    });
  });
}

function tail(text, lines = 30) {
  const rows = String(text ?? '').trimEnd().split(/\r?\n/);
  return rows.slice(-lines).join('\n');
}

function getByPath(object, path) {
  if (!path) return object;
  let current = object;
  for (const key of String(path).split('.')) {
    if (current === null || current === undefined) return undefined;
    current = current[key];
  }
  return current;
}

function readEvidence(item, context, matrixHolder) {
  const path = isAbsolute(item.evidence) ? item.evidence : join(repoRoot, item.evidence);
  if (!existsSync(path)) return { ok: false, reason: `证据缺失：${item.evidence}` };
  let record;
  try {
    record = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    return { ok: false, reason: `证据不是合法 JSON：${error.message}` };
  }
  if (!record || record.id !== item.id) return { ok: false, reason: `证据 id 不匹配：期望 ${item.id}，实际 ${record?.id}` };
  if (record.status !== 'pass' && record.status !== 'fail') return { ok: false, reason: `证据 status 必须是 pass|fail，当前 ${record.status}` };
  for (const field of ['operator', 'recordedAt', 'environment', 'details']) {
    if (typeof record[field] !== 'string' || !record[field].trim()) return { ok: false, reason: `证据缺少字段 ${field}` };
  }
  const installer = matrixHolder.matrix.binding?.artifacts?.find(artifact => artifact.id === 'installer');
  const installerPath = installer && resolve(repoRoot, installer.path);
  const setupSha256 = matrixHolder.setupSha256 ??= installerPath && existsSync(installerPath) && sha256File(installerPath);
  const version = context.releaseInfo?.version;
  if (!context.commit || !version || !setupSha256 || setupSha256 !== String(context.releaseInfo?.setupSha256).toLowerCase()) {
    return { ok: false, reason: '无法绑定验收证据：缺少当前提交、产品版本或一致的安装包 SHA-256' };
  }
  const expected = { commit: context.commit, version, setupSha256 };
  for (const [field, value] of Object.entries(expected)) {
    if (record.binding?.[field] !== value) return { ok: false, reason: `证据 binding.${field} 与当前产物不匹配` };
  }
  return { ok: true, record };
}

async function executeItem(item, context, options, matrixHolder) {
  const started = Date.now();
  const base = { id: item.id, phase: item.phase ?? 'other', kind: item.kind, blocking: item.blocking, title: item.title ?? item.id };
  const finish = (status, detail, extra = {}) => ({ ...base, status, detail, durationMs: Date.now() - started, ...extra });

  if (item.kind === 'skip') return finish('skip', `显式跳过：${item.reason}`);

  // 真实设备 / 人工项：以证据文件为准
  if (item.kind === 'real-device' || item.kind === 'manual') {
    const evidence = readEvidence(item, context, matrixHolder);
    if (!evidence.ok) return finish('untested', evidence.reason);
    const record = evidence.record;
    const detail = `${record.operator} @ ${record.recordedAt}｜${record.environment}｜${record.details}`;
    if (record.status === 'fail') return finish('fail', `证据判定失败：${detail}`);
    return finish('pass', detail, { evidence: item.evidence });
  }

  const type = item.type ?? (item.command ? 'command' : null);
  if (type === 'git') {
    const problems = [];
    const required = matrixHolder.matrix.binding?.requireBranch;
    if (required && context.branch !== required) problems.push(`分支 ${context.branch || 'unknown'} ≠ 要求 ${required}`);
    if (options.strictClean && context.dirtyFileCount > 0) problems.push(`工作区不干净（${context.dirtyFileCount} 个未提交文件）`);
    const note = `branch=${context.branch} commit=${context.commitShort} dirty=${context.dirtyFileCount}`;
    if (problems.length) return finish('fail', `${problems.join('；')}｜${note}`);
    return finish('pass', `${note}${context.dirtyFileCount ? `（脏文件：${context.dirtySample.join(' , ')}${context.dirtyFileCount > 10 ? ' …' : ''}）` : ''}`);
  }

  if (type === 'sha256') {
    const binding = matrixHolder.matrix.binding ?? {};
    const artifacts = binding.artifacts ?? [];
    if (artifacts.length === 0) return finish('fail', '矩阵 binding.artifacts 为空，无法绑定产物哈希');
    const problems = [];
    const lines = [];
    const actualById = {};
    for (const artifact of artifacts) {
      const path = isAbsolute(artifact.path) ? artifact.path : join(repoRoot, artifact.path);
      if (!existsSync(path)) {
        problems.push(`产物缺失：${artifact.path}`);
        continue;
      }
      const actual = sha256Path(path);
      actualById[artifact.id ?? artifact.path] = actual;
      if (options.freezeHashes) {
        lines.push(`${artifact.path} = ${actual}`);
      } else if (artifact.sha256) {
        if (artifact.sha256.toLowerCase() !== actual.toLowerCase()) problems.push(`哈希不匹配：${artifact.path}（矩阵冻结 ${artifact.sha256.slice(0, 12)}… ≠ 实际 ${actual.slice(0, 12)}…）`);
        else lines.push(`${artifact.path} = ${actual}（与冻结一致）`);
      } else {
        lines.push(`${artifact.path} = ${actual}（未冻结，发布前用 --freeze-hashes 冻结）`);
      }
    }
    const info = context.releaseInfo;
    if (binding.expectVersion && info?.version !== binding.expectVersion) {
      problems.push(`产物版本 ${info?.version ?? '缺失'} ≠ 期望 ${binding.expectVersion}，需重建安装包（pnpm build:desktop && pnpm build:installer）`);
    }
    const installer = artifacts.find(artifact => artifact.id === 'installer');
    const setupSha256 = installer && actualById[installer.id];
    if (setupSha256) {
      matrixHolder.setupSha256 = setupSha256;
      if (typeof info?.setupSha256 !== 'string' || info.setupSha256.toLowerCase() !== setupSha256) {
        problems.push('release-info.json 缺少正确的 setup.sha256（产物不同步）');
      }
      const sidecar = artifacts.find(artifact => artifact.id === 'installer-sha256');
      if (sidecar && actualById[sidecar.id]) {
        const expected = `${setupSha256}  ${installer.path.split(/[\\/]/).at(-1)}`;
        if (readFileSync(resolve(repoRoot, sidecar.path), 'utf8').trim().toLowerCase() !== expected.toLowerCase()) {
          problems.push('安装包 .sha256 文件与实际安装包不一致');
        }
      }
      const payload = artifacts.find(artifact => artifact.id === 'desktop-payload');
      if (payload && actualById[payload.id]) {
        const infoPath = artifacts.find(artifact => artifact.id === 'release-info')?.path ?? 'dist/release-info.json';
        if (typeof info?.payloadSource !== 'string'
          || resolve(repoRoot, dirname(infoPath), info.payloadSource) !== resolve(repoRoot, payload.path)) {
          problems.push('release-info.json 选定的产品目录与冻结目标不一致');
        } else {
          const manifestPath = join(resolve(repoRoot, payload.path), 'release-manifest.json');
          try {
            const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
            if (manifest.version !== info.version || manifest.profile !== info.profile) {
              problems.push('产品目录清单的版本或 profile 与 release-info.json 不一致');
            }
          } catch (error) {
            problems.push(`无法读取产品目录清单：${error.message}`);
          }
        }
      }
    }
    if (options.freezeHashes && problems.length === 0) {
      let changed = false;
      for (const artifact of artifacts) {
        const actual = actualById[artifact.id ?? artifact.path];
        if (actual && artifact.sha256 !== actual) { artifact.sha256 = actual; changed = true; }
      }
      if (changed) {
        writeFileSync(matrixHolder.path, `${JSON.stringify(matrixHolder.matrix, null, 2)}\n`, 'utf8');
        lines.push('已把当前哈希冻结回矩阵');
      }
    }
    const detail = problems.length ? `${problems.join('；')}｜${lines.join('；')}` : lines.join('；');
    return finish(problems.length ? 'fail' : 'pass', detail, { hashes: actualById });
  }

  if (type === 'http') {
    const timeoutMs = (item.timeoutSeconds ?? 20) * 1000;
    try {
      const response = await fetch(item.url, { signal: AbortSignal.timeout(timeoutMs), cache: 'no-store' });
      if (!response.ok) return finish('fail', `HTTP ${response.status}（${item.url}）`);
      const body = await response.json();
      const actual = getByPath(body, item.expectPath);
      const expected = item.expectValue;
      const matched = expected === undefined ? actual !== undefined && actual !== false && actual !== null : actual === expected;
      if (!matched) return finish('fail', `断言失败：${item.expectPath} = ${JSON.stringify(actual)}，期望 ${JSON.stringify(expected)}（${item.url}）`);
      return finish('pass', `${item.url} → ${item.expectPath}=${JSON.stringify(actual)}`);
    } catch (error) {
      return finish('fail', `探测失败：${error.message}（${item.url}）`);
    }
  }

  if (type === 'command') {
    const cwd = item.cwd ? join(repoRoot, item.cwd) : repoRoot;
    const env = item.phase === 'selfcheck' ? { ...process.env, ZHIYING_HEADLESS_OWNER: options.selfcheckOwner } : process.env;
    const result = await runShell(item.command, { cwd, timeoutSeconds: item.timeoutSeconds ?? 900, env });
    if (result.timedOut) return finish('fail', `超时（${item.timeoutSeconds ?? 900}s）：${item.command}\n${tail(result.output)}`, { outputTail: tail(result.output) });
    // #424 裁决：exit 77 = 命令级 SKIP（如 npmmirror 无 advisory 端点），reason 如实入报告、不阻断。
    if (result.code === 77) {
      const lines = String(result.output ?? '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
      const marked = [...lines].reverse().find(line => /^SKIP[:\s]/i.test(line));
      const reason = marked ?? lines.at(-1) ?? `命令以 exit 77 报告 SKIP：${item.command}`;
      return finish('skip', reason, { outputTail: tail(result.output) });
    }
    if (result.code !== 0) return finish('fail', `exit ${result.code}：${item.command}\n${tail(result.output)}`, { outputTail: tail(result.output) });
    return finish('pass', `exit 0（${(result.durationMs / 1000).toFixed(1)}s）：${item.command}`, { outputTail: tail(result.output, 8) });
  }

  return finish('fail', `未识别的检查类型：${type ?? '（无 type/command）'}`);
}

function renderMarkdown(context, report) {
  const statusIcon = { pass: '✅ PASS', fail: '❌ FAIL', skip: '⏭ SKIP', untested: '⬜ 未测' };
  const lines = [
    `# 发布门禁报告 · ${context.release}`,
    '',
    `- **门禁结果：${report.gate === 'PASS' ? '✅ PASS' : '❌ FAIL（阻断）'}**`,
    `- 生成时间：${report.generatedAt}（总耗时 ${(report.totalDurationMs / 1000).toFixed(1)}s）`,
    `- 范围：${report.partial ? `partial（--only：${report.scope.join(', ')}）` : '全矩阵'}`,
    `- 矩阵：\`${context.matrixPath}\`（sha256 ${context.matrixSha256.slice(0, 16)}…）`,
    '',
    '## 绑定上下文',
    '',
    '| 字段 | 值 |',
    '| --- | --- |',
    `| 分支 | \`${context.branch}\` |`,
    `| 提交 | \`${context.commitShort}\` |`,
    `| 工作区 | ${context.dirtyFileCount === 0 ? '干净' : `${context.dirtyFileCount} 个未提交文件`} |`,
    `| 环境 | ${context.os} · Node ${context.node} |`,
    `| FFmpeg | ${context.ffmpeg || '未检测到'} |`,
    `| 产物版本 | ${context.releaseInfo ? `${context.releaseInfo.version}（构建于 ${context.releaseInfo.createdAt}）` : 'release-info.json 缺失'} |`,
    '',
    '## 结果汇总',
    '',
    `- PASS ${report.summary.pass} / FAIL ${report.summary.fail} / SKIP ${report.summary.skip} / 未测 ${report.summary.untested}（共 ${report.items.length} 项，其中 blocking ${report.items.filter(item => item.blocking).length} 项）`,
    '',
    '## 明细',
    '',
    '| id | 阶段 | 类型 | 阻断 | 结果 | 耗时 | 说明 |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    ...report.items.map(item => `| ${item.id} | ${item.phase} | ${item.kind} | ${item.blocking ? '是' : '否'} | ${statusIcon[item.status]} | ${(item.durationMs / 1000).toFixed(1)}s | ${String(item.detail ?? '').replace(/\n/g, '<br>').replace(/\|/g, '\\|').slice(0, 400)} |`),
    '',
  ];
  const skipped = report.items.filter(item => item.status === 'skip');
  if (skipped.length) {
    lines.push('## SKIP 项（不阻断，发布评审需知悉）', '', ...skipped.map(item => `- **${item.id}**：${String(item.detail ?? '').split('\n')[0]}`), '');
  }
  const blocked = report.items.filter(item => item.blocking && item.status !== 'pass' && item.status !== 'skip');
  if (blocked.length) {
    lines.push('## 阻断项', '', ...blocked.map(item => `- **${item.id}**（${item.status}）：${String(item.detail ?? '').split('\n')[0]}`), '');
    lines.push('## 复测流程', '', `1. 修复问题（或补齐证据文件 \`${report.evidenceDir}\`）。`, `2. 单项复测：\`node scripts/release-gate.mjs --only ${blocked.map(item => item.id).join(',')}\``, '3. 全矩阵重跑通过后方可发布。', '');
  } else {
    lines.push('全部阻断项通过。发布时请用 `--strict-clean` 重跑并 `--freeze-hashes` 冻结产物哈希。', '');
  }
  return lines.join('\n');
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) { console.log(usage()); return 0; }
  const matrix = loadMatrix(options.matrix);
  const matrixHolder = { matrix, path: options.matrix };
  if (options.only) {
    const known = new Set(matrix.items.map(item => item.id));
    const unknown = [...options.only].filter(id => !known.has(id));
    if (unknown.length) fail2(`--only 含未知 id：${unknown.join(', ')}`);
  }
  const items = matrix.items.filter(item => !options.only || options.only.has(item.id));
  if (options.list) {
    for (const item of items) console.log(`${item.id}\t${item.phase ?? 'other'}\t${item.kind}\tblocking=${item.blocking}\t${item.title ?? ''}`);
    return 0;
  }

  const context = collectContext(matrix, options.matrix);
  console.log(`发布门禁 · ${context.release} · ${context.branch}@${context.commitShort} · ${items.length} 项${options.only ? '（partial）' : ''}`);

  const results = [];
  let aborted = false;
  let cleanupNeeded = false;
  options.selfcheckOwner = randomUUID();
  const cleanup = matrix.items.find(item => item.id === 'selfcheck-stop');
  const runItem = async item => {
    process.stdout.write(`  ▸ ${item.id} … `);
    const result = await executeItem(item, context, options, matrixHolder);
    results.push(result);
    console.log(`${result.status.toUpperCase()}（${(result.durationMs / 1000).toFixed(1)}s）`);
    return result;
  };
  try {
    for (const item of items) {
      if (item.id === 'selfcheck-start') cleanupNeeded = true;
      const result = await runItem(item);
      if (item === cleanup) cleanupNeeded = false;
      if (options.failFast && item.blocking && (result.status === 'fail' || result.status === 'untested')) {
        aborted = true;
        console.log('  --fail-fast：首个 blocking 失败，停止后续项');
        break;
      }
    }
  } finally {
    if (cleanupNeeded && cleanup) await runItem(cleanup);
  }
  if (aborted) {
    const done = new Set(results.map(result => result.id));
    for (const item of items) {
      if (!done.has(item.id)) results.push({ id: item.id, phase: item.phase ?? 'other', kind: item.kind, blocking: item.blocking, title: item.title ?? item.id, status: 'untested', detail: '--fail-fast 未执行', durationMs: 0 });
    }
  }

  const summary = { pass: 0, fail: 0, skip: 0, untested: 0 };
  for (const result of results) summary[result.status] += 1;
  // SKIP（矩阵 kind:skip 或命令 exit 77）如实入报告但不阻断；FAIL/未测仍阻断。
  const blocked = results.filter(result => result.blocking && result.status !== 'pass' && result.status !== 'skip');
  const report = {
    schemaVersion: 1,
    release: context.release,
    gate: blocked.length === 0 ? 'PASS' : 'FAIL',
    generatedAt: new Date().toISOString(),
    totalDurationMs: results.reduce((total, result) => total + (result.durationMs ?? 0), 0),
    partial: Boolean(options.only),
    scope: [...(options.only ?? [])],
    strictClean: options.strictClean,
    summary,
    context,
    evidenceDir: 'data/release-gate/evidence',
    blocked: blocked.map(result => ({ id: result.id, status: result.status, detail: String(result.detail ?? '').split('\n')[0] })),
    items: results,
  };

  const stamp = report.generatedAt.replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const reportDir = options.reportDir ?? join(REPORT_ROOT, stamp);
  mkdirSync(reportDir, { recursive: true });
  writeFileSync(join(reportDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  writeFileSync(join(reportDir, 'report.md'), renderMarkdown(context, report), 'utf8');

  console.log('');
  console.log(`门禁结果：${report.gate === 'PASS' ? 'PASS' : `FAIL（阻断 ${blocked.length} 项：${blocked.map(result => result.id).join(', ')}）`}`);
  console.log(`报告：${relative(repoRoot, join(reportDir, 'report.md')).replace(/\\/g, '/')}`);
  if (blocked.length) console.log(`复测：node scripts/release-gate.mjs --only ${blocked.map(result => result.id).join(',')}`);
  return report.gate === 'PASS' ? 0 : 1;
}

main().then(code => { process.exitCode = code; }).catch(error => {
  console.error(`门禁执行器异常：${error?.stack ?? error}`);
  process.exitCode = 2;
});
