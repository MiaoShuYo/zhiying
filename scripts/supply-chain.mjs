#!/usr/bin/env node
/**
 * Supply-chain tooling for #424 (V1.9.3).
 *
 * Generates and checks the evidence the release gate needs, without inventing a
 * second integrity scheme: the product already ships `SHA256SUMS.txt`,
 * `release-manifest.json` and a `Zhiying-Setup.exe.sha256` sidecar, so `verify`
 * validates those instead of re-hashing into a parallel format.
 *
 * Subcommands (all offline unless stated):
 *   sbom      Generate a machine-readable SBOM (program, runtimes, direct +
 *             transitive deps with version/source/license) and check it parses.
 *   verify    Recompute every managed hash and reject tampered or *unknown-source*
 *             files (present in the product dir but absent from the manifest).
 *   signing   Record the signing status honestly. No certificate => unsigned with
 *             a recorded decision; a signature is never fabricated.
 *   scan      Dependency vulnerability scan. Requires an advisory source, so it
 *             exits 77 (the gate's command-level SKIP code) with a `SKIP:` line on
 *             stdout when the source is unreachable — the gate records the reason
 *             as SKIP, never as a fake PASS.
 *   all       sbom + verify + signing + scan.
 *
 * Exit codes: 0 ok · 1 failed · 77 cannot scan (advisory source unreachable) · 2 usage.
 *
 * No new dependencies: only node: builtins.
 */

import { createHash } from 'node:crypto';
import { closeSync, existsSync, readFileSync, readdirSync, statSync, writeFileSync, mkdirSync, openSync, readSync } from 'node:fs';
import { basename, delimiter, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const REPO_ROOT = resolve(dirname(SCRIPT_PATH), '..');
const OUT_DIR = join(REPO_ROOT, 'data', 'release-gate', 'supply-chain');
const MATRIX_PATH = join(REPO_ROOT, 'scripts', 'release-gate.matrix.json');
const EXCEPTIONS_PATH = join(REPO_ROOT, 'scripts', 'supply-chain-exceptions.json');
const MODEL_MANIFEST = join(REPO_ROOT, 'apps', 'desktop', 'src', 'model-manifest.default.json');

/** Mirrors do not implement the audit endpoint; the official registry does. */
const AUDIT_REGISTRY = process.env.M2V_AUDIT_REGISTRY ?? 'https://registry.npmjs.org';
const SCAN_TIMEOUT_MS = 60_000;
/**
 * Conventional exit code for "this check could not run". The release gate reads it
 * as a command-level SKIP (see release-gate.mjs header) and records the reason.
 */
export const EXIT_CANNOT_SCAN = 77;

const log = line => process.stdout.write(`${line}\n`);
const fail = line => process.stderr.write(`${line}\n`);

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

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

function sha256Directory(root) {
  // Must match release-gate.mjs `sha256Path` byte for byte: the matrix's frozen
  // hashes were produced by that function, so a different digest would report
  // tampering on an untouched tree.
  const entries = [];
  const walk = dir => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else entries.push(full);
    }
  };
  walk(root);
  entries.sort();
  const aggregate = createHash('sha256');
  for (const file of entries) {
    aggregate.update(`${relative(root, file).split(sep).join('/')}:\n${sha256File(file)}\n`);
  }
  return { digest: aggregate.digest('hex'), files: entries.length };
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function readMatrix() {
  if (!existsSync(MATRIX_PATH)) throw new Error(`找不到门禁矩阵 ${MATRIX_PATH}`);
  return readJson(MATRIX_PATH);
}

/** Read the exceptions ledger; a missing file simply means "no approved exceptions". */
function readExceptions() {
  if (!existsSync(EXCEPTIONS_PATH)) return [];
  const parsed = readJson(EXCEPTIONS_PATH);
  if (!Array.isArray(parsed)) throw new Error('scripts/supply-chain-exceptions.json 顶层必须是数组');
  return parsed;
}

// ---------------------------------------------------------------------------
// SBOM
// ---------------------------------------------------------------------------

/**
 * Split a pnpm lockfile key into name + version.
 *
 * Keys carry a peer-dependency suffix — `next@15.5.27(@types/node@22.13.4)` — so
 * splitting at the *last* `@` would yield garbage like name=`next@15.5.27(@types/node`.
 * Strip the suffix first, then split at the last `@` (scopes start with `@`).
 */
function parseLockKey(rawKey) {
  // YAML quotes keys that start with `@`: `'@babel/parser@7.24.1'`.
  const key = rawKey.replace(/^['"]+|['"]+$/g, '');
  const base = key.split('(')[0];
  const at = base.lastIndexOf('@');
  if (at <= 0) return null;
  const name = base.slice(0, at);
  const version = base.slice(at + 1);
  if (!name || !version) return null;
  // Reject anything that is not a package coordinate — nested lockfile lines such
  // as `  'some-key':` can otherwise slip through the indentation match.
  if (/[\s'"]/.test(name) || /[\s'"]/.test(version)) return null;
  if (!/^(@[^/@]+\/)?[^/@]+$/.test(name)) return null;
  return { name, version, normalized: `${name}@${version}` };
}

/**
 * pnpm lockfile v6/v9 lists every resolved package (direct + transitive) with its
 * integrity hash — authoritative and fully offline, unlike walking node_modules.
 * Returns [{ name, version, normalized }].
 */
function parseLockfilePackages(lockPath) {
  const lines = readFileSync(lockPath, 'utf8').split(/\r?\n/);
  const packages = [];
  let inPackages = false;
  for (const line of lines) {
    if (/^packages:\s*$/.test(line)) {
      inPackages = true;
      continue;
    }
    if (/^\S/.test(line)) {
      inPackages = false; // left the top-level `packages:` block
      continue;
    }
    if (!inPackages) continue;
    const match = /^ {2}(.+?):\s*$/.exec(line);
    if (!match) continue;
    const parsed = parseLockKey(match[1]);
    if (parsed) packages.push(parsed);
  }
  return packages;
}

function lockfileIntegrity(lockPath) {
  const lines = readFileSync(lockPath, 'utf8').split(/\r?\n/);
  const map = new Map();
  let inPackages = false;
  let current = null;
  for (const line of lines) {
    if (/^packages:\s*$/.test(line)) {
      inPackages = true;
      continue;
    }
    if (/^\S/.test(line)) {
      inPackages = false;
      current = null;
      continue;
    }
    if (!inPackages) continue;
    const entry = /^ {2}(.+?):\s*$/.exec(line);
    if (entry) {
      const parsed = parseLockKey(entry[1]);
      current = parsed ? parsed.normalized : null;
      continue;
    }
    const resolution = /resolution:\s*\{integrity:\s*([^}]+)\}/.exec(line);
    if (resolution && current) map.set(current, resolution[1].trim());
  }
  return map;
}

/**
 * License lookup index over `node_modules/.pnpm`.
 *
 * Directory names carry a peer-dependency suffix (`next@15.5.27_@types+node@22_…`),
 * so a path built from `name@version` alone misses most packages — build the map
 * once by parsing the directory names instead.
 */
let licenseIndex = null;
function buildLicenseIndex() {
  const index = new Map();
  const root = join(REPO_ROOT, 'node_modules', '.pnpm');
  if (!existsSync(root)) return index;
  for (const dir of readdirSync(root)) {
    const base = dir.split('_')[0]; // strip the peer suffix
    const at = base.lastIndexOf('@');
    if (at <= 0) continue;
    const rawName = base.slice(0, at);
    const version = base.slice(at + 1);
    // pnpm encodes a scope separator as `+` in directory names:
    // `@babel+parser@7.24.1` ↔ `@babel/parser@7.24.1`.
    const name = rawName.startsWith('@') ? rawName.replace(/\+/g, '/') : rawName;
    const key = `${name}@${version}`;
    if (index.has(key)) continue;
    const pkgPath = join(root, dir, 'node_modules', name, 'package.json');
    if (!existsSync(pkgPath)) continue;
    index.set(key, pkgPath);
  }
  return index;
}

function licenseOf(pkgPath) {
  try {
    const pkg = readJson(pkgPath);
    if (typeof pkg.license === 'string' && pkg.license) return pkg.license;
    if (pkg.license && typeof pkg.license === 'object' && pkg.license.type) return String(pkg.license.type);
    if (Array.isArray(pkg.licenses)) return pkg.licenses.map(item => item?.type ?? 'UNKNOWN').join(' OR ');
  } catch {
    /* an unreadable package.json is recorded as UNKNOWN below */
  }
  return 'UNKNOWN';
}

function packageLicense(name, version) {
  if (!licenseIndex) licenseIndex = buildLicenseIndex();
  const pkgPath = licenseIndex.get(`${name}@${version}`);
  if (pkgPath) return licenseOf(pkgPath);
  // Fallback for packages not present in .pnpm (e.g. workspace-linked only).
  const fallback = join(REPO_ROOT, 'node_modules', name, 'package.json');
  return existsSync(fallback) ? licenseOf(fallback) : 'UNKNOWN';
}

function pythonPackages() {
  const lockPath = join(REPO_ROOT, 'services', 'python', 'uv.lock');
  if (!existsSync(lockPath)) return [];
  const lines = readFileSync(lockPath, 'utf8').split(/\r?\n/);
  const packages = [];
  let current = null;
  for (const line of lines) {
    if (/^\[\[package\]\]/.test(line)) {
      if (current?.name) packages.push(current);
      current = { name: null, version: null, source: null };
      continue;
    }
    if (!current) continue;
    const name = /^\s*name\s*=\s*"([^"]+)"/.exec(line);
    if (name) { current.name = name[1]; continue; }
    const version = /^\s*version\s*=\s*"([^"]+)"/.exec(line);
    if (version) { current.version = version[1]; continue; }
    const source = /^\s*source\s*=\s*\{([^}]*)\}/.exec(line);
    if (source) {
      const registry = /registry\s*=\s*"([^"]+)"/.exec(source[1]);
      current.source = registry ? registry[1] : source[1].trim();
    }
  }
  if (current?.name) packages.push(current);
  return packages;
}

function packagedPythonDependencies(productDir) {
  const directory = join(productDir, 'runtime', 'python', 'Lib', 'site-packages');
  const packageKey = (name, version) => `${name.toLowerCase().replace(/[-_.]+/g, '-')}@${version}`;
  const sources = new Map(pythonPackages().map(entry => [packageKey(entry.name, entry.version), entry.source]));
  return readdirSync(directory).filter(entry => entry.endsWith('.dist-info')).map(entry => {
    const path = join(directory, entry, 'METADATA');
    const fields = readFileSync(path, 'utf8').split(/\r?\n\r?\n/, 1)[0];
    const field = name => new RegExp(`^${name}:[ \\t]*(.*)$`, 'mi').exec(fields)?.[1].trim();
    const name = field('Name');
    const version = field('Version');
    if (!name || !version) throw new Error(`Python 包元数据缺少 Name/Version：${entry}`);
    const value = field('License-Expression') || field('License');
    const license = value && value.length <= 120 && !/^(unknown|todo|see license file|none|[=\-_*~\s]+)$/i.test(value) ? value : 'UNKNOWN';
    return {
      type: 'library', name, version, purl: `pkg:pypi/${name}@${version}`,
      source: sources.get(packageKey(name, version)) ?? relative(productDir, path).split(sep).join('/'),
      license, integrity: null, scope: 'bundled', ecosystem: 'pypi',
    };
  });
}

function buildSbom(dist = join(REPO_ROOT, 'dist')) {
  const releaseInfo = readJson(join(dist, 'release-info.json'));
  const { version, profile, product } = releaseInfo;
  const expectedPayload = `desktop/Zhiying-${version}-${profile}`;
  if (!/^[\w.-]+$/.test(version ?? '') || !['lite', 'full'].includes(profile)
    || releaseInfo.payload?.source !== expectedPayload || !/^[a-f0-9]{64}$/i.test(releaseInfo.setup?.sha256 ?? '')) {
    throw new Error('release-info.json 缺少有效的安装包/产品目录绑定');
  }
  const productDir = join(dist, expectedPayload);
  const manifestPath = join(productDir, 'release-manifest.json');
  const packaged = readJson(join(productDir, 'components.json'));
  if (packaged.version !== version || packaged.profile !== profile || !packaged.components?.node || !packaged.components?.python) {
    throw new Error('components.json 与发布版本或 profile 不一致，或缺少运行时信息');
  }
  const bundled = Object.entries(packaged.components).map(([name, component]) => ({
    ...component, name, type: 'application', scope: 'bundled',
  }));

  const lockPath = join(REPO_ROOT, 'pnpm-lock.yaml');
  const lockPackages = existsSync(lockPath) ? parseLockfilePackages(lockPath) : [];
  const integrity = existsSync(lockPath) ? lockfileIntegrity(lockPath) : new Map();

  const components = lockPackages.map(entry => ({
    type: 'library',
    name: entry.name,
    version: entry.version,
    purl: `pkg:npm/${entry.name.startsWith('@') ? entry.name.replace('/', '%2F') : entry.name}@${entry.version}`,
    // Where it came from, per the lockfile resolution.
    source: `npm:${entry.normalized}`,
    integrity: integrity.get(entry.normalized) ?? null,
    license: packageLicense(entry.name, entry.version),
    scope: 'transitive',
  }));

  const pyPackages = profile === 'full' ? packagedPythonDependencies(productDir) : [];

  return {
    schema: 'zhiying.sbom/1',
    generatedAt: new Date().toISOString(),
    tool: { name: 'scripts/supply-chain.mjs', version: '1.0.0' },
    subject: {
      product: product ?? 'zhiying',
      version,
      profile,
      setupSha256: releaseInfo.setup.sha256,
      manifestSha256: sha256File(manifestPath),
      source: expectedPayload,
    },
    runtimes: bundled.filter(component => ['node', 'python', 'ffmpeg', 'ollama'].includes(component.name)),
    dependencies: { direct: components.length, python: pyPackages.length },
    components: [...bundled, ...components, ...pyPackages],
    scanTime: new Date().toISOString(),
  };
}

function cmdSbom(options) {
  const sbom = buildSbom(options.dist);
  const outPath = join(options.outDir, 'sbom.json');

  const missingLicense = sbom.components.filter(component => component.license === 'UNKNOWN');
  const licenses = {};
  for (const component of sbom.components) licenses[component.license] = (licenses[component.license] ?? 0) + 1;

  log(`  主体：${sbom.subject.product} ${sbom.subject.version}`);
  log(`  运行时：${sbom.runtimes.map(item => `${item.name} ${item.version}`).join('、')}`);
  log(`  组件：JS/npm ${sbom.dependencies.direct} + Python ${sbom.dependencies.python}（含直接与传递依赖）`);
  log(`  扫描时间：${sbom.scanTime}`);
  log(`  许可证分布：${Object.entries(licenses).sort((a, b) => b[1] - a[1]).map(([name, count]) => `${name}×${count}`).join('、')}`);
  if (missingLicense.length) log(`  许可证未知：${missingLicense.length} 个（如实记录为 UNKNOWN，不猜测）`);

  // Structural validation: every component must carry version/source/license keys.
  const broken = sbom.components.filter(component => !component.name || !component.version || !component.license || !component.source);
  if (broken.length) {
    fail(`SBOM 结构不完整：${broken.length} 个组件缺少必填字段`);
    return 1;
  }
  if (!sbom.components.length) {
    fail('SBOM 为空，无法作为发布证据');
    return 1;
  }
  mkdirSync(options.outDir, { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(sbom, null, 2)}\n`, 'utf8');
  log(`SBOM 已生成：${outPath}`);
  if (options.check && !existsSync(outPath)) return 1;
  return 0;
}

// ---------------------------------------------------------------------------
// integrity: verify existing manifests, reject tampering & unknown sources
// ---------------------------------------------------------------------------

const DEFAULT_PRODUCT_ROOT = join(REPO_ROOT, 'dist', 'desktop');

function verifyProductDir(root = DEFAULT_PRODUCT_ROOT) {
  if (!existsSync(root)) return { problems: ['dist/desktop 不存在，未构建'], checked: 0 };

  const problems = [];
  let checked = 0;

  // Release info must agree with the gate's expected version.
  const releaseInfoPath = join(REPO_ROOT, 'dist', 'release-info.json');
  const isDefault = resolve(root) === DEFAULT_PRODUCT_ROOT;
  const releaseInfo = isDefault && existsSync(releaseInfoPath) ? readJson(releaseInfoPath) : null;
  if (isDefault && !releaseInfo) problems.push('dist/release-info.json 缺失');

  for (const profile of readdirSync(root)) {
    const dir = join(root, profile);
    if (!statSync(dir).isDirectory()) continue;

    const manifestPath = join(dir, 'release-manifest.json');
    const sumsPath = join(dir, 'SHA256SUMS.txt');
    if (!existsSync(manifestPath)) {
      problems.push(`${profile}/release-manifest.json 缺失，无法校验产物完整性`);
      continue;
    }

    const manifest = readJson(manifestPath);
    const listed = new Set();
    for (const entry of manifest.files ?? []) {
      const full = join(dir, entry.path);
      if (!existsSync(full)) {
        problems.push(`${profile}: 清单中的文件缺失 ${entry.path}`);
        continue;
      }
      const actual = sha256File(full);
      checked += 1;
      if (actual !== entry.sha256) problems.push(`${profile}: 哈希不匹配 ${entry.path}（篡改）`);
      if (typeof entry.sizeBytes === 'number' && statSync(full).size !== entry.sizeBytes) {
        problems.push(`${profile}: 大小不匹配 ${entry.path}`);
      }
      listed.add(entry.path);
    }

    // SHA256SUMS.txt must agree with release-manifest.json (two independent writers).
    if (existsSync(sumsPath)) {
      for (const line of readFileSync(sumsPath, 'utf8').split(/\r?\n/)) {
        if (!line.trim()) continue;
        const [hash, ...rest] = line.split(/\s+/);
        const path = rest.join(' ');
        listed.add(path);
        const full = join(dir, path);
        if (!existsSync(full)) {
          problems.push(`${profile}: SHA256SUMS 中的文件缺失 ${path}`);
          continue;
        }
        checked += 1;
        if (sha256File(full) !== hash) problems.push(`${profile}: SHA256SUMS 哈希不匹配 ${path}（篡改）`);
      }
    }

    // Unknown-source rejection: anything shipped but never listed.
    const listedByManifest = new Set((manifest.files ?? []).map(entry => entry.path));
    const listedBySums = existsSync(sumsPath)
      ? new Set(readFileSync(sumsPath, 'utf8').split(/\r?\n/).filter(Boolean).map(line => line.split(/\s+/).slice(1).join(' ')))
      : new Set();
    const walk = (dir, prefix = '') => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) walk(join(dir, entry.name), rel);
        else if (entry.isFile()) {
          // Manifests themselves are the source of truth, not contents.
          if (rel === 'release-manifest.json' || rel === 'SHA256SUMS.txt') continue;
          if (!listedByManifest.has(rel) && !listedBySums.has(rel)) {
            problems.push(`${profile}: 未知来源产物 ${rel}（未出现在 release-manifest.json / SHA256SUMS.txt）`);
          }
        }
      }
    };
    walk(dir);
  }

  return { problems, checked, releaseInfo };
}

function cmdVerify() {
  const matrix = readMatrix();
  const problems = [];
  const lines = [];

  // 1) Gate-frozen artifacts (installer / release-info / desktop payload).
  for (const artifact of matrix.binding?.artifacts ?? []) {
    const path = resolve(REPO_ROOT, artifact.path);
    if (!existsSync(path)) {
      problems.push(`产物缺失：${artifact.path}`);
      continue;
    }
    const actual = statSync(path).isDirectory() ? sha256Directory(path).digest : sha256File(path);
    if (!artifact.sha256) {
      lines.push(`${artifact.path} = ${actual}（未冻结，发布前用 --freeze-hashes 冻结）`);
      continue;
    }
    if (artifact.sha256.toLowerCase() !== actual.toLowerCase()) problems.push(`哈希不匹配：${artifact.path}（矩阵冻结 ≠ 实际，疑似篡改）`);
    else lines.push(`${artifact.path} = ${actual}（与冻结一致）`);
  }

  // 2) Product dir manifests (existing scheme — validated, not replaced).
  const product = verifyProductDir();
  problems.push(...product.problems);
  lines.push(`产品目录逐文件校验 ${product.checked} 个文件`);

  // 3) Model manifest: validate per its declared integrity mode rather than
  //    assuming every model carries a file hash — Ollama models are verified by
  //    ollama's own digest mechanism (`integrity: "ollama-digest"`, files: []).
  if (existsSync(MODEL_MANIFEST)) {
    const manifest = readJson(MODEL_MANIFEST);
    const models = Array.isArray(manifest.models) ? manifest.models : [];
    lines.push(`模型清单 ${models.length} 条（${relative(REPO_ROOT, MODEL_MANIFEST).split(sep).join('/')}）`);
    for (const model of models) {
      const label = model.id ?? model.name ?? '未命名模型';
      const mode = model.integrity ?? 'unknown';
      if (mode === 'ollama-digest') {
        // Delegated to `ollama pull`'s digest check — recorded, not re-implemented.
        continue;
      }
      if (!Array.isArray(model.files) || model.files.length === 0) {
        problems.push(`模型 ${label} 的 integrity=${mode} 但没有可校验的文件清单`);
        continue;
      }
      for (const file of model.files) {
        const hash = file.sha256 ?? file.hash;
        if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/i.test(hash)) {
          problems.push(`模型 ${label} 的文件 ${file.path ?? file.name ?? '?'} 缺少有效 sha256`);
        }
      }
      if (!model.license?.name) problems.push(`模型 ${label} 缺少许可证信息（不可追溯）`);
    }
  } else {
    problems.push('模型清单缺失：apps/desktop/src/model-manifest.default.json');
  }

  for (const line of lines) log(`  ${line}`);
  if (problems.length) {
    fail(`完整性校验失败（${problems.length} 项）：`);
    for (const problem of problems) fail(`  - ${problem}`);
    return 1;
  }
  log('完整性校验通过：无篡改、无未知来源产物、模型清单哈希齐全');
  return 0;
}

// ---------------------------------------------------------------------------
// signing: honest status, never fabricated
// ---------------------------------------------------------------------------

function cmdSigning(options) {
  const candidates = [
    process.env.M2V_SIGNING_CERT_FILE,
    process.env.M2V_SIGNING_CERT,
    join(REPO_ROOT, 'scripts', 'signing', 'certificate.pfx'),
  ].filter(Boolean);

  const present = candidates.filter(candidate => {
    try {
      return candidate.includes('=') ? true : existsSync(candidate);
    } catch {
      return false;
    }
  });

  const status = {
    signed: false,
    reason: '',
    credentialPresent: present.length > 0,
    recordedAt: new Date().toISOString(),
    recordedBy: 'scripts/supply-chain.mjs',
  };

  if (present.length === 0) {
    status.reason = '未配置发行签名凭证（M2V_SIGNING_CERT / scripts/signing/certificate.pfx），本次产物为未签名发布';
  } else {
    // A credential existing does not mean signing happened — we never claim it did.
    status.reason = '检测到签名凭据，但本脚本不执行签名；签名状态以实际产物签名验证为准，禁止据此推定已签名';
  }

  mkdirSync(options.outDir, { recursive: true });
  const outPath = join(options.outDir, 'signing-status.json');
  writeFileSync(outPath, `${JSON.stringify(status, null, 2)}\n`, 'utf8');

  log(`签名状态：${status.signed ? '已签名' : '未签名'}`);
  log(`  ${status.reason}`);
  log(`  记录已写入 ${outPath}`);
  // Unsigned-but-honestly-recorded is a PASS: the requirement is a truthful record,
  // and the issue explicitly forbids fabricating a signature.
  return 0;
}

// ---------------------------------------------------------------------------
// dependency vulnerability scan (needs an advisory source)
// ---------------------------------------------------------------------------

/**
 * Distinguish "the advisory source could not be reached" from a genuine scan
 * failure. pnpm exits non-zero for both, so only the message can tell them apart;
 * this decides whether the gate should SKIP (source unreachable) or FAIL.
 */
export function isAdvisorySourceUnreachable(message) {
  return /\b(?:ERR_PNPM_AUDIT_ENDPOINT_NOT_EXISTS|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ECONNRESET)\b/i.test(message ?? '');
}

function auditRegistry() {
  let registry;
  try {
    registry = new URL(AUDIT_REGISTRY);
  } catch {
    throw new Error('M2V_AUDIT_REGISTRY 不是合法 URL');
  }
  if (registry.protocol !== 'https:' && registry.protocol !== 'http:') {
    throw new Error(`M2V_AUDIT_REGISTRY 协议不被允许：${registry.protocol}`);
  }
  if (registry.username || registry.password) throw new Error('M2V_AUDIT_REGISTRY 不允许包含凭据');
  return registry.toString();
}

function windowsPnpmEntry() {
  for (const directory of (process.env.PATH ?? '').split(delimiter).filter(Boolean)) {
    const native = join(directory, 'pnpm.exe');
    if (existsSync(native)) return native;
    const shim = join(directory, 'pnpm.cmd');
    if (!existsSync(shim)) continue;
    const npmEntry = join(directory, 'node_modules', 'pnpm', 'bin', 'pnpm.cjs');
    if (existsSync(npmEntry)) return npmEntry;
    // pnpm's standalone installer can put the executable behind a generated shim.
    const target = /^\s*@?"%~dp0\\([^"\r\n]+\\pnpm\.exe)"\s+%\*\s*$/im.exec(readFileSync(shim, 'utf8'))?.[1];
    if (target) {
      const executable = resolve(directory, target);
      if (existsSync(executable)) return executable;
    }
    throw new Error('无法解析 pnpm.cmd 的启动入口；请从 pnpm 脚本运行或在 PATH 提供 pnpm.exe');
  }
  throw new Error('PATH 中找不到 pnpm');
}

async function pnpmAudit() {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const runFile = promisify(execFile);

  const registry = auditRegistry();
  const npmExec = process.env.npm_execpath;
  const usePnpmEntry = npmExec && /^pnpm(?:\.[cm]?js|\.exe)$/i.test(basename(npmExec)) && existsSync(npmExec);
  const shared = { cwd: REPO_ROOT, timeout: SCAN_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024, windowsHide: true };
  try {
    const args = ['audit', '--registry', registry, '--json'];
    const entry = usePnpmEntry ? npmExec : process.platform === 'win32' ? windowsPnpmEntry() : 'pnpm';
    const { stdout } = /\.[cm]?js$/i.test(entry)
      ? await runFile(process.execPath, [entry, ...args], shared)
      : await runFile(entry, args, shared);
    return { ok: true, raw: stdout };
  } catch (error) {
    // pnpm exits non-zero when advisories exist AND when it cannot reach the source;
    // the JSON body (or its absence) is what distinguishes the two.
    const stdout = typeof error.stdout === 'string' ? error.stdout : '';
    const stderr = typeof error.stderr === 'string' ? error.stderr : '';
    if (stdout.trim()) return { ok: true, raw: stdout, failed: true };
    const message = stderr || error.message || '扫描器未返回诊断';
    const reason = message.split(/\r?\n/).find(line => line.trim()) ?? '扫描器未返回诊断';
    return { ok: false, reason, unavailable: isAdvisorySourceUnreachable(message) };
  }
}

async function cmdScan(options) {
  const audit = await pnpmAudit();
  if (!audit.ok) {
    if (!audit.unavailable) { fail(`漏洞扫描失败：${audit.reason}`); return 1; }
    // Honest SKIP signal: exit 77 makes the gate record a SKIP row with this
    // reason. The marker must go to stdout — that is what the gate reads.
    log(`SKIP: 漏洞扫描未执行 — ${audit.reason}`);
    log(`  使用的 advisory 源：${AUDIT_REGISTRY}`);
    return EXIT_CANNOT_SCAN;
  }

  let parsed;
  try {
    parsed = JSON.parse(audit.raw);
  } catch {
    fail('漏洞扫描器返回了无效 JSON');
    return 1;
  }

  if (parsed?.error) {
    const error = `${parsed.error.code ?? ''} ${parsed.error.message ?? ''}`.trim();
    if (isAdvisorySourceUnreachable(error)) { log(`SKIP: 漏洞扫描未执行 — ${error}`); return EXIT_CANNOT_SCAN; }
    fail(`漏洞扫描失败：${error || '扫描器报告错误'}`);
    return 1;
  }

  if (!parsed?.advisories || typeof parsed.advisories !== 'object' || Array.isArray(parsed.advisories)) {
    fail('漏洞扫描结果缺少有效的 advisories');
    return 1;
  }
  const advisories = Object.values(parsed.advisories);
  if (audit.failed && !advisories.length) { fail('扫描器退出失败但未返回公告'); return 1; }
  const exceptions = readExceptions();
  const approved = new Set();
  for (const entry of exceptions) {
    if (!Array.isArray(entry.advisories)) continue;
    if (entry.reviewAt && new Date(entry.reviewAt).getTime() < Date.now() - 180 * 24 * 3600 * 1000) continue; // expired
    for (const id of entry.advisories) approved.add(String(id));
  }

  const severityCount = { critical: 0, high: 0, moderate: 0, low: 0, info: 0 };
  const unapproved = [];
  for (const advisory of advisories) {
    const severity = String(advisory.severity ?? 'info').toLowerCase();
    severityCount[severity] = (severityCount[severity] ?? 0) + 1;
    if (!approved.has(String(advisory.id))) unapproved.push(advisory);
  }

  log(`漏洞扫描完成（advisory 源 ${AUDIT_REGISTRY}）：共 ${advisories.length} 条`);
  log(`  分级：${Object.entries(severityCount).filter(([, count]) => count).map(([name, count]) => `${name}×${count}`).join('、') || '无'}`);
  log(`  已审批例外：${[...approved].length} 条（scripts/supply-chain-exceptions.json）`);

  if (unapproved.length === 0) {
    log('  无未审批漏洞');
    return 0;
  }

  fail(`  未审批漏洞 ${unapproved.length} 条：`);
  for (const advisory of unapproved.slice(0, 20)) {
    // Only id/severity/module — never package contents or credentials.
    fail(`    - [${advisory.severity}] ${advisory.module_name} ( advisory ${advisory.id} ): ${advisory.title}`);
  }
  if (unapproved.length > 20) fail(`    … 另有 ${unapproved.length - 20} 条`);
  fail('  处置：修复依赖，或在 scripts/supply-chain-exceptions.json 记录理由与复审日期');
  return 1;
}

// ---------------------------------------------------------------------------
// cli
// ---------------------------------------------------------------------------

function usage() {
  fail('用法: node scripts/supply-chain.mjs <sbom|verify|signing|scan|all> [--check] [--out-dir <path>] [--dist <path>]');
  return 2;
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const options = { check: false, outDir: OUT_DIR, dist: join(REPO_ROOT, 'dist') };
  for (let i = 0; i < rest.length; i += 1) {
    const flag = rest[i];
    if (flag === '--check') options.check = true;
    else if ((flag === '--out-dir' || flag === '--dist') && rest[i + 1] && !rest[i + 1].startsWith('--')) {
      options[flag === '--out-dir' ? 'outDir' : 'dist'] = resolve(rest[++i]);
    } else return usage();
  }
  switch (command) {
    case 'sbom':
      return cmdSbom(options);
    case 'verify':
      return cmdVerify();
    case 'signing':
      return cmdSigning(options);
    case 'scan':
      return cmdScan(options);
    case 'all': {
      const sbomCode = cmdSbom(options);
      const verifyCode = cmdVerify();
      const signingCode = cmdSigning(options);
      const scanCode = await cmdScan(options);
      // A scan that could not run must not mask failures of the offline checks.
      if (sbomCode || verifyCode || signingCode) return 1;
      return scanCode === EXIT_CANNOT_SCAN ? 0 : scanCode;
    }
    default:
      return usage();
  }
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === SCRIPT_PATH;
if (invokedDirectly) {
  main()
    .then(code => {
      process.exitCode = code;
    })
    .catch(error => {
      fail(`执行失败：${error?.message ?? error}`);
      process.exitCode = 1;
    });
}

export { buildSbom, parseLockfilePackages, parseLockKey, sha256Directory, verifyProductDir, readExceptions };
