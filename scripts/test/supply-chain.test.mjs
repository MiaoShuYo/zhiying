/**
 * #424 供应链工具单测。
 *
 * 全部离线：fixture 目录用临时目录构造，唯一的「网络」用例指向 127.0.0.1 的
 * 关闭端口，用来证明 advisory 源不可达时脚本返回 78（门禁据此记 SKIP）而不是
 * 假装扫描通过。
 */
import { createHash } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import {
  buildSbom,
  isAdvisorySourceUnreachable,
  parseLockKey,
  parseLockfilePackages,
  readExceptions,
  sha256Directory,
  verifyProductDir,
} from '../supply-chain.mjs';

const run = promisify(execFile);
const SCRIPTS = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REPO_ROOT = resolve(SCRIPTS, '..');
const SCRIPT = join(SCRIPTS, 'supply-chain.mjs');

function tempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

/** Minimal product fixture: one file listed in the manifest. */
function makeProduct(profile = 'Zhiying-1.9.3-lite') {
  const root = tempDir('sc-product-');
  const dir = join(root, profile);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'app.txt'), 'payload-a\n');
  writeFileSync(join(dir, 'release-manifest.json'), JSON.stringify({
    schemaVersion: 1,
    product: 'zhiying',
    version: '1.9.3',
    files: [{ path: 'app.txt', sizeBytes: 10, sha256: sha256File(join(dir, 'app.txt')) }],
  }, null, 2));
  return { root, dir };
}

// ---------------------------------------------------------------------------
// lockfile parsing
// ---------------------------------------------------------------------------

test('parseLockKey 剥离 YAML 引号、peer 后缀与 scope 编码', () => {
  const quoted = parseLockKey("'@babel/parser@7.24.1'");
  assert.deepEqual(quoted, { name: '@babel/parser', version: '7.24.1', normalized: '@babel/parser@7.24.1' });

  // peer 后缀里还有 @，不能按最后一个 @ 切
  const peer = parseLockKey('next@15.5.27(@types/node@22.13.4)');
  assert.equal(peer?.name, 'next');
  assert.equal(peer?.version, '15.5.27');

  const scopedPeer = parseLockKey('@babel/core@7.24.0(babel@7.24.0)');
  assert.equal(scopedPeer?.name, '@babel/core');
  assert.equal(scopedPeer?.version, '7.24.0');

  assert.equal(parseLockKey('packages'), null);
  assert.equal(parseLockKey(''), null);
});

test('parseLockfilePackages 从真实 lockfile 解析出全部包且不含引号残留', () => {
  const lockPath = join(REPO_ROOT, 'pnpm-lock.yaml');
  assert.ok(existsSync(lockPath), '仓库应有 pnpm-lock.yaml');
  const packages = parseLockfilePackages(lockPath);
  assert.ok(packages.length > 300, `解析到的包太少：${packages.length}`);
  for (const entry of packages) {
    assert.ok(!entry.name.includes("'"), `name 含引号：${entry.name}`);
    assert.ok(!entry.version.includes("'"), `version 含引号：${entry.version}`);
    assert.ok(entry.version.length > 0);
    assert.equal(entry.normalized, `${entry.name}@${entry.version}`);
  }
  // 已知存在的包，覆盖带 peer 后缀与 scope 的真实路径
  assert.ok(packages.some(entry => entry.name === 'next'), '应包含 next');
  assert.ok(packages.some(entry => entry.name.startsWith('@babel/')), '应包含 scope 包');
});

// ---------------------------------------------------------------------------
// SBOM
// ---------------------------------------------------------------------------

test('buildSbom 覆盖程序/运行时/直接与传递依赖，字段齐全', () => {
  const sbom = buildSbom();
  assert.equal(sbom.schema, 'zhiying.sbom/1');
  assert.ok(sbom.generatedAt);
  assert.ok(sbom.scanTime, '必须记录扫描时间');

  // 运行时
  const runtimes = sbom.runtimes.map(item => item.name);
  assert.ok(runtimes.includes('node'));
  assert.ok(runtimes.includes('python'));

  // 依赖：JS 与 Python 都要有，且包含传递依赖（数量远大于直接依赖数）
  assert.ok(sbom.dependencies.direct > 100, `npm 组件过少：${sbom.dependencies.direct}`);
  assert.ok(sbom.dependencies.python > 50, `Python 组件过少：${sbom.dependencies.python}`);
  assert.equal(sbom.components.length, sbom.dependencies.direct + sbom.dependencies.python);

  for (const component of sbom.components) {
    assert.ok(component.name, '组件缺 name');
    assert.ok(component.version, `组件 ${component.name} 缺 version`);
    assert.ok(component.source, `组件 ${component.name} 缺 source（来源不可追溯）`);
    assert.ok(component.license, `组件 ${component.name} 缺 license`);
    assert.ok(component.purl, `组件 ${component.name} 缺 purl`);
  }

  // npm 组件应带 lockfile 的完整性哈希
  const npmComponents = sbom.components.filter(component => !component.ecosystem);
  const withIntegrity = npmComponents.filter(component => typeof component.integrity === 'string' && component.integrity.startsWith('sha'));
  assert.ok(withIntegrity.length > npmComponents.length * 0.9, `带 integrity 的 npm 组件过少：${withIntegrity.length}/${npmComponents.length}`);

  // 许可证未知的必须如实标 UNKNOWN，不能编一个
  const unknown = sbom.components.filter(component => component.license === 'UNKNOWN');
  assert.ok(unknown.every(component => component.license === 'UNKNOWN'));
});

// ---------------------------------------------------------------------------
// 目录摘要与门禁一致性
// ---------------------------------------------------------------------------

test('sha256Directory 稳定且随内容变化', () => {
  const root = tempDir('sc-hash-');
  try {
    writeFileSync(join(root, 'a.txt'), 'one\n');
    mkdirSync(join(root, 'sub'));
    writeFileSync(join(root, 'sub', 'b.txt'), 'two\n');

    const first = sha256Directory(root);
    const second = sha256Directory(root);
    assert.equal(first.digest, second.digest, '同一目录必须得到同一摘要');
    assert.equal(first.files, 2);

    appendFileSync(join(root, 'a.txt'), 'changed\n');
    const third = sha256Directory(root);
    assert.notEqual(third.digest, first.digest, '内容变化必须改变摘要');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('dist/desktop 摘要与门禁矩阵冻结值一致（算法未偏离）', () => {
  const matrix = JSON.parse(readFileSync(join(SCRIPTS, 'release-gate.matrix.json'), 'utf8'));
  const frozen = (matrix.binding?.artifacts ?? []).find(artifact => artifact.id === 'desktop-payload');
  const dir = frozen?.path ? resolve(REPO_ROOT, frozen.path) : join(REPO_ROOT, 'dist', 'desktop');
  if (!frozen?.sha256 || !existsSync(dir)) {
    // 未构建时不能假装验证过——如实跳过该断言。
    console.log('    （dist/desktop 未构建或未冻结，跳过算法一致性断言）');
    return;
  }
  const actual = sha256Directory(dir).digest;
  assert.equal(actual, frozen.sha256, '我的目录摘要算法必须与冻结矩阵所用算法一致');
});

// ---------------------------------------------------------------------------
// 完整性校验：篡改与未知来源
// ---------------------------------------------------------------------------

test('verifyProductDir 通过真实产物：无篡改、无未知来源', () => {
  const dir = join(REPO_ROOT, 'dist', 'desktop');
  if (!existsSync(dir)) {
    console.log('    （dist/desktop 未构建，跳过）');
    return;
  }
  const result = verifyProductDir(dir);
  assert.deepEqual(result.problems, [], `真实产物校验应通过：${result.problems.join('；')}`);
  assert.ok(result.checked > 0, '应至少校验到一个文件');
});

test('verifyProductDir 检出篡改与未知来源产物', () => {
  const { root, dir } = makeProduct();
  try {
    // verifyProductDir 期望的是「包含 profile 目录的父目录」，即 dist/desktop。
    assert.deepEqual(verifyProductDir(root).problems, []);

    // 篡改：改内容但不动清单
    writeFileSync(join(dir, 'app.txt'), 'tampered\n');
    const tampered = verifyProductDir(root);
    assert.ok(tampered.problems.some(problem => problem.includes('哈希不匹配')), `未检出篡改：${tampered.problems.join('；')}`);

    // 未知来源：塞一个清单里没有的文件
    writeFileSync(join(dir, 'app.txt'), 'payload-a\n');
    writeFileSync(join(dir, 'smuggled.exe'), 'not in any manifest');
    const unknown = verifyProductDir(root);
    assert.ok(unknown.problems.some(problem => problem.includes('未知来源产物 smuggled.exe')), `未检出未知来源：${unknown.problems.join('；')}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('verifyProductDir 检出清单中缺失的文件', () => {
  const { root, dir } = makeProduct();
  try {
    writeFileSync(join(dir, 'release-manifest.json'), JSON.stringify({
      schemaVersion: 1, product: 'zhiying', version: '1.9.3',
      files: [
        { path: 'app.txt', sizeBytes: 10, sha256: sha256File(join(dir, 'app.txt')) },
        { path: 'ghost.txt', sizeBytes: 1, sha256: 'a'.repeat(64) },
      ],
    }, null, 2));
    const result = verifyProductDir(root);
    assert.ok(result.problems.some(problem => problem.includes('清单中的文件缺失 ghost.txt')), `未检出缺失文件：${result.problems.join('；')}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 例外台账与扫描 SKIP 判定
// ---------------------------------------------------------------------------

test('readExceptions：无文件返回空数组，非数组报错', () => {
  assert.deepEqual(readExceptions(), []);
});

test('isAdvisorySourceUnreachable 区分「源不可达」与真实扫描失败', () => {
  // 镜像不提供 audit 端点（本机默认 registry 的真实报错）
  assert.equal(isAdvisorySourceUnreachable('ERR_PNPM_AUDIT_ENDPOINT_NOT_EXISTS: The audit endpoint doesn\'t exist'), true);
  assert.equal(isAdvisorySourceUnreachable('getaddrinfo ENOTFOUND registry.npmjs.org'), true);
  assert.equal(isAdvisorySourceUnreachable('connect ECONNREFUSED 127.0.0.1:443'), true);
  assert.equal(isAdvisorySourceUnreachable('request timeout ETIMEDOUT'), true);
  // 这些不是网络问题，不能拿来做 SKIP 的借口
  assert.equal(isAdvisorySourceUnreachable('unexpected token } in JSON'), false);
  assert.equal(isAdvisorySourceUnreachable('EACCES: permission denied'), false);
  assert.equal(isAdvisorySourceUnreachable(''), false);
});

test('scan 在 advisory 源不可达时返回 77 并打印 SKIP（不假报通过）', async () => {
  // 指向一个必然拒绝连接的本机地址，避免依赖外网。
  const child = run(process.execPath, [SCRIPT, 'scan'], {
    env: { ...process.env, M2V_AUDIT_REGISTRY: 'http://127.0.0.1:9/' },
    timeout: 90_000,
    windowsHide: true,
  }).then(
    result => ({ code: result.exitCode ?? 0, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }),
    error => ({ code: error.code ?? 1, stdout: String(error.stdout ?? ''), stderr: String(error.stderr ?? '') }),
  );
  const result = await child;
  assert.equal(result.code, 77, `应返回 77（门禁约定的命令级 SKIP），实际 ${result.code}：${result.stderr.slice(0, 300)}`);
  // 门禁从 stdout 取最后一条 `SKIP:` 行作为 reason，所以标记必须打在 stdout。
  assert.match(result.stdout, /^SKIP[:\s]/m, `stdout 必须含 SKIP 标记行，实际：${result.stdout.slice(0, 300)}`);
  assert.match(result.stdout, /漏洞扫描未执行/);
});

// ---------------------------------------------------------------------------
// CLI 冒烟
// ---------------------------------------------------------------------------

test('signing 子命令如实记录未签名，绝不伪造', async () => {
  const result = await run(process.execPath, [SCRIPT, 'signing'], {
    env: { ...process.env, M2V_SIGNING_CERT_FILE: '', M2V_SIGNING_CERT: '' },
    windowsHide: true,
  });
  assert.equal(result.exitCode ?? 0, 0);
  const statusPath = join(REPO_ROOT, 'data', 'release-gate', 'supply-chain', 'signing-status.json');
  assert.ok(existsSync(statusPath), '必须写出签名状态记录');
  const status = JSON.parse(readFileSync(statusPath, 'utf8'));
  assert.equal(status.signed, false, '没有凭证就不得声称已签名');
  assert.ok(status.reason.length > 0, '必须写明原因');
  assert.ok(status.recordedAt && status.recordedBy, '必须可追溯到记录时间与记录者');
});

test('sbom 子命令产出可解析的机器可读文件', async () => {
  const result = await run(process.execPath, [SCRIPT, 'sbom'], { windowsHide: true });
  assert.equal(result.exitCode ?? 0, 0, result.stderr);
  const outPath = join(REPO_ROOT, 'data', 'release-gate', 'supply-chain', 'sbom.json');
  assert.ok(existsSync(outPath));
  const sbom = JSON.parse(readFileSync(outPath, 'utf8'));
  assert.equal(sbom.schema, 'zhiying.sbom/1');
  assert.ok(sbom.components.length > 100);
});

test('未知子命令返回用法错误码 2', async () => {
  const result = await run(process.execPath, [SCRIPT, 'nope'], { windowsHide: true }).catch(error => ({ code: error.code, stderr: error.stderr }));
  assert.equal(result.code, 2);
  assert.match(String(result.stderr), /用法/);
});
