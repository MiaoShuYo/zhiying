/**
 * #107-7/#102-13/#103-15/#107-8 冻结发布产物回归（R4 Inno Setup 6）。
 * 冻结校验比对 Lead 提供的 pinned sha256/size；Inno Setup.exe 含编译时间戳，重建后字节哈希会变化，
 * 因此 E2E 自建产物只断言结构/版本/release-info 内部一致性，不比对 pinned sha（契约 §2.7/§8.6）。
 * #139: 冻结发布校验设 M2V_VERIFY_FROZEN=1，强制比对 pinned sha256/大小；否则按重建产物校验。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { REPO_ROOT } from './_helpers/temp';
import { sha256File } from './_helpers/fsx';
import { readPeInfo, readExeVersionInfo } from './_helpers/gui';
import { assemblyVersionPattern, distProductDir, distVersion, productVersionPattern } from './_helpers/dist-version';

// 临时目录兼容启动壳重建：2026-11-15
const PINNED_SETUP_SHA = 'a2a42935a660557297f1c07fad47516a4ce590a7e85bee6345eceb38be768538';
const PINNED_SETUP_SIZE = 24_923_136;
const PINNED_INNO_VERSION = '6.7.3';
const DIST = path.join(REPO_ROOT, 'dist');
const SETUP = path.join(DIST, 'Zhiying-Setup.exe');
// 版本动态读取（#423）：锚点为 dist/release-info.json 的 version，测试断言各产物彼此一致。
const DIST_VERSION = distVersion() ?? '';
const PRODUCT = distProductDir();

interface ReleaseInfo {
  version?: string;
  profile?: string;
  installer?: string;
  innoVersion?: string;
  setup?: { sha256?: string; sizeBytes?: number };
  payload?: { embedded?: boolean; mode?: string; source?: string };
  components?: { components?: Record<string, { version?: string; source?: string; license?: string }> };
}

function readReleaseInfo(): ReleaseInfo {
  return JSON.parse(fs.readFileSync(path.join(DIST, 'release-info.json'), 'utf8')) as ReleaseInfo;
}

function peVersionInfo(exe: string): Record<string, string> {
  return readExeVersionInfo(exe);
}

test('[#103-15/#107-7 R4-Inno] 冻结产物 Zhiying-Setup.exe：pinned sha256/大小、PE subsystem=2、FileVersion/ProductVersion 与 release-info 版本一致、FileDescription、.sha256/release-info 三方一致', async (t) => {
  if (!fs.existsSync(SETUP)) {
    t.skip('dist/ 未构建（干净检出由 E2E 构建同链路产物覆盖）');
    return;
  }
  const actualSha = await sha256File(SETUP);
  const actualSize = fs.statSync(SETUP).size;
  // #139: a hash mismatch is no longer treated as an intentional rebuild. With M2V_VERIFY_FROZEN=1
  // (frozen-release validation) the pinned hash and size are enforced; otherwise the artifact is
  // validated as a rebuild: only the pinned hash/size are skipped, every structural and internal
  // consistency check below still runs against the artifact's own hash.
  const frozen = process.env.M2V_VERIFY_FROZEN === '1';
  if (frozen) {
    assert.equal(actualSize, PINNED_SETUP_SIZE, 'Setup.exe 大小与冻结产物不一致');
    assert.equal(actualSha, PINNED_SETUP_SHA, 'Setup.exe sha256 与冻结产物不一致');
  } else if (actualSha !== PINNED_SETUP_SHA) {
    t.diagnostic(`重建产物校验：sha256=${actualSha}, size=${actualSize}（冻结发布请设 M2V_VERIFY_FROZEN=1 强制比对 pinned 值）`);
  }
  const expectedSha = frozen ? PINNED_SETUP_SHA : actualSha;
  const expectedSize = frozen ? PINNED_SETUP_SIZE : actualSize;
  const pe = readPeInfo(SETUP);
  assert.equal(pe.subsystem, 2, `Zhiying-Setup.exe 必须为 GUI 子系统(2)，实际 ${pe.subsystem}（${pe.subsystemLabel}）`);
  const version = peVersionInfo(SETUP);
  assert.match(version.fileVersion ?? '', productVersionPattern(DIST_VERSION), `FileVersion 应为 ${DIST_VERSION}.x: ${version.fileVersion}`);
  assert.match(version.productVersion ?? '', productVersionPattern(DIST_VERSION), `ProductVersion 应为 ${DIST_VERSION}.x: ${version.productVersion}`);
  assert.match(version.fileDescription ?? '', /知影.*安装程序/, `FileDescription 应为“知影 Zhiying 安装程序”: ${version.fileDescription}`);
  // .sha256 三方一致
  const shaFile = fs.readFileSync(path.join(DIST, 'Zhiying-Setup.exe.sha256'), 'utf8').trim();
  const match = /^([0-9a-f]{64})\s+Zhiying-Setup\.exe$/.exec(shaFile);
  assert.ok(match, `.sha256 文件格式非法: ${shaFile}`);
  assert.equal(match![1], expectedSha, '.sha256 与产物不一致');
  const releaseInfo = readReleaseInfo();
  assert.equal(releaseInfo.version, DIST_VERSION);
  assert.equal(path.basename(PRODUCT), `Zhiying-${releaseInfo.version}-lite`, '版本化运行目录与 release-info.version 不一致');
  assert.equal(releaseInfo.profile, 'lite');
  assert.equal(releaseInfo.installer, 'inno-setup', 'release-info.installer 应为 inno-setup');
  assert.equal(releaseInfo.innoVersion, PINNED_INNO_VERSION, `release-info.innoVersion 应为 ${PINNED_INNO_VERSION}`);
  assert.equal(releaseInfo.setup?.sha256, expectedSha, 'release-info.setup.sha256 与产物不一致');
  assert.equal(releaseInfo.setup?.sizeBytes, expectedSize);
  assert.equal(releaseInfo.payload?.embedded, true, 'lite 应内嵌 payload');
  assert.equal(releaseInfo.payload?.mode, 'inno-files', 'payload 模式应为 inno-files');
  assert.ok(!JSON.stringify(releaseInfo).includes(REPO_ROOT.replace(/\\/g, '\\\\')), 'release-info 泄漏本机绝对路径');
  // 构建期工具链存在（可复现构建依赖）
  const iscc = process.env.ISCC_PATH ?? path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'Inno Setup 6', 'ISCC.exe');
  assert.ok(fs.existsSync(iscc), `缺少 Inno Setup ISCC: ${iscc}`);
});

test('[#102-13/#107-7 R4-Inno] 冻结版本化运行目录：Zhiying.exe Console(3)/assembly 版本一致、runtime node、release-manifest 全量哈希、SHA256SUMS、components', async (t) => {
  if (!fs.existsSync(PRODUCT)) {
    t.skip('dist/desktop 未构建（干净检出由 E2E 构建同链路产物覆盖）');
    return;
  }
  const launcher = path.join(PRODUCT, 'Zhiying.exe');
  assert.equal(fs.readFileSync(launcher).subarray(0, 2).toString('ascii'), 'MZ');
  assert.equal(readPeInfo(launcher).subsystem, 3, 'Zhiying.exe 启动器必须保持 Console(3)');
  const launcherVersion = peVersionInfo(launcher);
  assert.match(launcherVersion.fileVersion ?? '', assemblyVersionPattern(DIST_VERSION), `Zhiying.exe FileVersion 应为 ${DIST_VERSION}.0: ${launcherVersion.fileVersion}`);
  assert.ok(fs.existsSync(path.join(PRODUCT, 'runtime', 'node', 'node.exe')), '缺少 bundled node.exe');
  for (const rel of ['app/desktop/index.js', 'app/desktop/cli/launcher-cli.mjs', 'app/desktop/cli/maintenance-cli.mjs', 'app/fixtures/python.mjs', 'app/fixtures/web.mjs', 'app/fixtures/worker.mjs', 'app/fixtures/ollama.mjs', 'config/install.template.json', 'components.json', 'release-manifest.json', 'SHA256SUMS.txt']) {
    assert.ok(fs.existsSync(path.join(PRODUCT, rel)), `冻结运行目录缺少 ${rel}`);
  }
  const manifestRaw = fs.readFileSync(path.join(PRODUCT, 'release-manifest.json'), 'utf8');
  const manifest = JSON.parse(manifestRaw) as { version: string; profile: string; files: Array<{ path: string; sizeBytes: number; sha256: string }> };
  assert.equal(manifest.version, DIST_VERSION, 'release-manifest 版本应与 release-info.version 一致');
  assert.equal(manifest.profile, 'lite');
  assert.ok(manifest.files.length > 10);
  assert.ok(!manifestRaw.includes('generatedAt'), 'release-manifest 不应包含 generatedAt');
  for (const entry of manifest.files) {
    const file = path.join(PRODUCT, entry.path);
    assert.ok(fs.existsSync(file), `manifest 文件缺失: ${entry.path}`);
    assert.equal(fs.statSync(file).size, entry.sizeBytes, `manifest size 不匹配: ${entry.path}`);
    assert.equal(await sha256File(file), entry.sha256, `manifest sha256 不匹配: ${entry.path}`);
  }
  const sums = fs.readFileSync(path.join(PRODUCT, 'SHA256SUMS.txt'), 'utf8').trim().split(/\r?\n/);
  assert.equal(sums.length, manifest.files.length, 'SHA256SUMS 行数与 manifest 不符');
  const byPath = new Map(manifest.files.map((entry) => [entry.path, entry.sha256]));
  for (const line of sums) {
    const match = /^([0-9a-f]{64})  (.+)$/.exec(line);
    assert.ok(match, `SHA256SUMS 行非法: ${line}`);
    assert.equal(byPath.get(match![2]), match![1], `SHA256SUMS 与 manifest 不一致: ${match![2]}`);
  }
  const components = JSON.parse(fs.readFileSync(path.join(PRODUCT, 'components.json'), 'utf8')) as { version: string; profile: string; components: Record<string, { version?: string; source?: string; license?: string }> };
  assert.equal(components.version, DIST_VERSION, 'components.json 版本应与 release-info.version 一致');
  assert.equal(components.profile, 'lite');
  for (const name of ['node', 'launcher', 'python', 'ffmpeg', 'ollama', 'web']) {
    assert.ok(components.components[name], `components 缺少 ${name}`);
    assert.ok((components.components[name].license ?? '').length > 0, `components.${name} 缺少许可证`);
  }
  assert.ok(!JSON.stringify(components).includes(REPO_ROOT.replace(/\\/g, '\\\\')), 'components.json 泄漏本机绝对路径');
  void spawnSync;
});


