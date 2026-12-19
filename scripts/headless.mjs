#!/usr/bin/env node
/**
 * Headless 无界面服务编排（V1.9.3 · #346）。
 *
 * 口径（契约 §1）：业务 API 宿主仍是 Next web 服务；headless = 不开浏览器、无 UI 交互跑完整流程。
 * 一条命令拉起 python(8000) + web(3000) + worker，支持前台（Ctrl+C 优雅停整树）与 --daemon 后台
 * （写 data/tmp/headless.pid，--stop 按 pid 停树、幂等）。
 *
 * 无第三方依赖：端口占用探测自实现（netstat/tasklist，POSIX 用 lsof/ss），不跨包 import apps/desktop。
 */
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, delimiter, dirname, join, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { connect as netConnect } from 'node:net';
import { spawn, spawnSync } from 'node:child_process';

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const DEFAULT_WEB_PORT = 3000;
const DEFAULT_PYTHON_PORT = 8000;
const DEFAULT_START_TIMEOUT_MS = 180_000;
/** 单次健康探测上限；轮询间隔。 */
const HEALTH_FETCH_TIMEOUT_MS = 5_000;
const HEALTH_POLL_INTERVAL_MS = 1_000;
/** 优雅停止时等待子进程自然退出的上限，超过则强制收尾。 */
const GRACEFUL_STOP_MS = 8_000;
/** 心跳/健康里 worker 视为新鲜的阈值（与 /api/health 一致）。 */
const WORKER_HEARTBEAT_MAX_AGE_S = 20;
const FFmpeg_CANDIDATES = [
  process.env.M2V_FFMPEG_BIN,
  'D:\\Tools\\ffmpeg-8.1.2-full-shared\\bin',
  'D:\\Tools\\ffmpeg-8.1.2-full_build-shared\\bin',
];

export class HeadlessError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = 'HeadlessError';
    this.code = code;
    Object.assign(this, extra);
  }
}

function defaultRepoRoot() {
  return resolvePath(dirname(SCRIPT_PATH), '..');
}

function timestamp() {
  const now = new Date();
  const pad = value => String(value).padStart(2, '0');
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

/** data/logs/headless-<ts>.{web,python,worker,supervisor}.log 布局。 */
export function runtimePaths(repoRoot, stamp) {
  const dir = join(repoRoot, 'data', 'logs');
  return {
    web: join(dir, `headless-${stamp}.web.log`),
    python: join(dir, `headless-${stamp}.python.log`),
    worker: join(dir, `headless-${stamp}.worker.log`),
    supervisor: join(dir, `headless-${stamp}.supervisor.log`),
  };
}

function parsePort(raw, fallback, name) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const text = String(raw).trim();
  if (!/^\d+$/.test(text) || Number(text) < 1 || Number(text) > 65535) {
    throw new HeadlessError('config', `${name} 必须是 1–65535 的整数端口，当前值：${raw}`);
  }
  return Number(text);
}

function parseTimeoutSeconds(raw, name) {
  const text = String(raw).trim();
  if (!/^\d+$/.test(text) || Number(text) < 5 || Number(text) > 7200) {
    throw new HeadlessError('config', `${name} 必须是 5–7200 的整数秒，当前值：${raw}`);
  }
  return Number(text) * 1000;
}

/** 解析 CLI 与环境变量；非法配置立即抛 HeadlessError('config')。 */
export function parseOptions(argv = [], env = process.env, repoRoot = defaultRepoRoot()) {
  const flags = new Set();
  let timeoutArg = null;
  let stampArg = null;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '-h') { flags.add('--help'); continue; }
    if (arg === '--daemon' || arg === '--stop' || arg === '--supervise' || arg === '--help') { flags.add(arg); continue; }
    if (arg === '--timeout') { timeoutArg = argv[++index]; continue; }
    if (arg.startsWith('--timeout=')) { timeoutArg = arg.slice('--timeout='.length); continue; }
    if (arg === '--stamp') { stampArg = argv[++index]; continue; }
    if (arg.startsWith('--stamp=')) { stampArg = arg.slice('--stamp='.length); continue; }
    throw new HeadlessError('config', `未知参数：${arg}（可用：--daemon --stop --help --timeout <秒>）`);
  }
  const webPort = parsePort(env.ZHIYING_HEADLESS_WEB_PORT, DEFAULT_WEB_PORT, 'ZHIYING_HEADLESS_WEB_PORT');
  const pythonPort = parsePort(env.ZHIYING_HEADLESS_PYTHON_PORT, DEFAULT_PYTHON_PORT, 'ZHIYING_HEADLESS_PYTHON_PORT');
  if (webPort === pythonPort) throw new HeadlessError('config', `Web 与 Python 端口不能相同（${webPort}）`);
  const mode = String(env.ZHIYING_HEADLESS_MODE ?? 'dev').toLowerCase();
  if (mode !== 'dev' && mode !== 'prod') {
    throw new HeadlessError('config', `ZHIYING_HEADLESS_MODE 只支持 dev 或 prod，当前值：${env.ZHIYING_HEADLESS_MODE}`);
  }
  let timeoutMs = DEFAULT_START_TIMEOUT_MS;
  if (env.ZHIYING_HEADLESS_START_TIMEOUT) timeoutMs = parseTimeoutSeconds(env.ZHIYING_HEADLESS_START_TIMEOUT, 'ZHIYING_HEADLESS_START_TIMEOUT');
  if (timeoutArg !== null) timeoutMs = parseTimeoutSeconds(timeoutArg, '--timeout');
  const stamp = stampArg || timestamp();
  const owner = env.ZHIYING_HEADLESS_OWNER;
  if (owner && !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(owner)) throw new HeadlessError('config', '无效的 headless 运行标识');
  return {
    help: flags.has('--help'),
    daemon: flags.has('--daemon'),
    stop: flags.has('--stop'),
    supervise: flags.has('--supervise'),
    webPort,
    pythonPort,
    mode,
    timeoutMs,
    stamp,
    repoRoot,
    pidFile: join(repoRoot, 'data', 'tmp', owner ? `headless-${owner}.pid` : 'headless.pid'),
    paths: runtimePaths(repoRoot, stamp),
  };
}

// ---------------------------------------------------------------- 进程/端口探测

function isPidAlive(pid) {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error && error.code === 'EPERM';
  }
}

/** 读取进程列表 → Map<pid, image>。Windows 用 tasklist，POSIX 用 ps。 */
async function listProcessesDefault(runCommand) {
  const map = new Map();
  if (process.platform === 'win32') {
    const result = await runCommand('tasklist', ['/fo', 'csv', '/nh'], { timeout: 15_000 });
    for (const line of String(result.stdout ?? '').split(/\r?\n/)) {
      const match = /^"([^"]*)","(\d+)"/.exec(line.trim());
      if (match) map.set(Number(match[2]), match[1]);
    }
  } else {
    const result = await runCommand('ps', ['-eo', 'pid=,comm='], { timeout: 15_000 });
    for (const line of String(result.stdout ?? '').split(/\n/)) {
      const match = /^\s*(\d+)\s+(.+)$/.exec(line);
      if (match) map.set(Number(match[1]), match[2].trim());
    }
  }
  return map;
}

function localPortOf(address) {
  return String(address ?? '').split(':').pop() ?? '';
}

/** 端口监听者：netstat（POSIX: lsof/ss）→ { open, pid, image }。探测自实现，不跨包。 */
async function probePortOwner(port, runCommand) {
  const open = await new Promise(done => {
    const socket = netConnect({ port, host: '127.0.0.1' });
    const finish = value => { socket.destroy(); done(value); };
    socket.setTimeout(600);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
  if (!open) return { open: false, pid: null, image: null };
  let pid = null;
  if (process.platform === 'win32') {
    const netstat = await runCommand('netstat', ['-ano', '-p', 'tcp'], { timeout: 15_000 });
    for (const line of String(netstat.stdout ?? '').split(/\r?\n/)) {
      const parts = line.trim().split(/\s+/);
      if (parts.length >= 5 && parts[3] === 'LISTENING' && localPortOf(parts[1]) === String(port)) {
        pid = Number(parts[4]);
        break;
      }
    }
    if (pid) {
      const list = await listProcessesDefault(runCommand);
      return { open: true, pid, image: list.get(pid) ?? null };
    }
    return { open: true, pid: null, image: null };
  }
  const lsof = await runCommand('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN'], { timeout: 15_000 });
  const match = /^(\S+)\s+\d+\s+\S+\s+\S+\s+\S+\s+\S+\s+\S+\s+\S+\s+(\d+)/m.exec(String(lsof.stdout ?? ''));
  if (match) return { open: true, pid: Number(match[2]), image: match[1] };
  const ss = await runCommand('ss', ['-ltnp'], { timeout: 15_000 });
  const ssMatch = new RegExp(`:${port}\\s[^\\n]*pid=(\\d+)`).exec(String(ss.stdout ?? ''));
  return { open: true, pid: ssMatch ? Number(ssMatch[1]) : null, image: null };
}

function runCommandDefault(command, args, options = {}) {
  return new Promise(done => {
    let child;
    try {
      child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, ...options.spawn });
    } catch (error) {
      done({ code: -1, stdout: '', stderr: String(error), error });
      return;
    }
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', chunk => { stdout += chunk; });
    child.stderr?.on('data', chunk => { stderr += chunk; });
    const timer = options.timeout
      ? setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* 已退出 */ } }, options.timeout)
      : null;
    const finish = value => { if (timer) clearTimeout(timer); done({ stdout, stderr, ...value }); };
    child.once('error', error => finish({ code: -1, error }));
    child.once('exit', code => finish({ code: code ?? -1 }));
  });
}

// ---------------------------------------------------------------- 健康检查

async function fetchHealthJson(url, fetchImpl, timeoutMs) {
  try {
    const response = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs), cache: 'no-store' });
    if (!response.ok) return null;
    const body = await response.json();
    return body && typeof body === 'object' ? body : null;
  } catch {
    return null;
  }
}

/**
 * 轮询 /api/health 直到 health.ok===true、超时或被取消（子进程提前退出）。
 * 永不抛错：网络失败计入 lastError 继续轮询。
 */
export async function waitForHealth(options) {
  const {
    url,
    timeoutMs,
    intervalMs = HEALTH_POLL_INTERVAL_MS,
    fetchImpl = globalThis.fetch,
    sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
    now = Date.now,
    isCancelled = () => false,
  } = options;
  const startedAt = now();
  const deadline = startedAt + timeoutMs;
  let health = null;
  let lastError = null;
  for (;;) {
    if (isCancelled()) return { ok: false, cancelled: true, timedOut: false, health, lastError, elapsedMs: now() - startedAt };
    try {
      const response = await fetchImpl(url, { signal: AbortSignal.timeout(HEALTH_FETCH_TIMEOUT_MS), cache: 'no-store' });
      if (response.ok) {
        const body = await response.json();
        if (body && body.ok === true) return { ok: true, cancelled: false, timedOut: false, health: body, lastError: null, elapsedMs: now() - startedAt };
        health = body ?? null;
        lastError = body ? 'health.ok=false' : '响应不是 JSON 对象';
      } else {
        lastError = `HTTP ${response.status}`;
      }
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    if (now() >= deadline) return { ok: false, cancelled: false, timedOut: true, health, lastError, elapsedMs: now() - startedAt };
    await sleep(intervalMs);
  }
}

/** 端口空闲 / 已有知影实例（attach）/ 被外部占用（conflict）。 */
async function checkExistingInstance(webPort, deps) {
  const owner = await deps.probePort(webPort);
  if (!owner.open) return { kind: 'free' };
  const health = await fetchHealthJson(`http://127.0.0.1:${webPort}/api/health`, deps.fetchImpl, 3_000);
  if (health) return { kind: 'attached', health, owner };
  return { kind: 'conflict', owner };
}

// ---------------------------------------------------------------- 日志与 pid 文件

function readTailDefault(path, lines = 30, maxBytes = 128 * 1024) {
  try {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size === 0) return '（无内容）';
    const length = Math.min(stat.size, maxBytes);
    const buffer = Buffer.alloc(length);
    const fd = openSync(path, 'r');
    try {
      readSync(fd, buffer, 0, length, stat.size - length);
    } finally {
      closeSync(fd);
    }
    const text = buffer.toString('utf8');
    const rows = text.split(/\r?\n/);
    if (stat.size > length) rows.shift();
    return rows.filter((row, index) => row !== '' || index < rows.length - 1).slice(-lines).join('\n') || '（无内容）';
  } catch {
    return '（日志文件不存在或无法读取）';
  }
}

function collectTailsDefault(paths, deps, roles = ['web', 'python', 'worker']) {
  const sections = [];
  for (const role of roles) {
    const path = paths?.[role];
    if (!path) continue;
    sections.push(`--- ${basename(path)}（最后 30 行） ---\n${deps.readTail(path, 30)}`);
  }
  return sections.join('\n\n');
}

function readPidFileDefault(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

function writePidFileDefault(path, state) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

function removeFileDefault(path) {
  try {
    unlinkSync(path);
  } catch { /* 已不存在 */ }
}

function openLogDefault(path) {
  mkdirSync(dirname(path), { recursive: true });
  return openSync(path, 'a');
}

// ---------------------------------------------------------------- 依赖注入

/** 默认依赖；测试用注入覆盖任意一项（spawn/探测/健康/时钟/日志）。 */
function makeDefaults(injected = {}) {
  const runCommand = (command, args, opts) => runCommandDefault(command, args, opts);
  const base = {
    now: Date.now,
    sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
    fetchImpl: (url, init) => globalThis.fetch(url, init),
    runCommand,
    spawn,
    isAlive: isPidAlive,
    listProcesses: () => listProcessesDefault(runCommand),
    probePort: port => probePortOwner(port, runCommand),
    signal: (pid, sig) => { try { process.kill(pid, sig); } catch { /* 已退出 */ } },
    killTree: async pid => {
      if (process.platform === 'win32') await runCommand('taskkill', ['/PID', String(pid), '/T', '/F'], { timeout: 20_000 });
      else { try { process.kill(pid, 'SIGTERM'); } catch { /* 已退出 */ } }
    },
    killPid: async pid => {
      if (process.platform === 'win32') await runCommand('taskkill', ['/PID', String(pid), '/F'], { timeout: 15_000 });
      else { try { process.kill(pid, 'SIGKILL'); } catch { /* 已退出 */ } }
    },
    openLog: openLogDefault,
    closeLog: fd => { try { closeSync(fd); } catch { /* 已关闭 */ } },
    readPidFile: readPidFileDefault,
    writePidFile: writePidFileDefault,
    removeFile: removeFileDefault,
    fileExists: path => existsSync(path),
    readTail: readTailDefault,
    log: message => console.log(message),
    warn: message => console.error(message),
    preflight: preflightDefault,
    resolveFfmpeg: resolveFfmpeg8Default,
    readHeartbeat: readHeartbeatDefault,
  };
  const merged = { ...base, ...injected };
  merged.collectTails = injected.collectTails ?? ((paths, roles) => collectTailsDefault(paths, merged, roles));
  return merged;
}

function withDefaults(_options, injected = {}) {
  return makeDefaults(injected);
}

// ---------------------------------------------------------------- 前置检查

async function preflightDefault(o) {
  const checks = [
    [existsSync(join(o.repoRoot, 'node_modules')), '未找到 node_modules。请先在仓库根目录运行 pnpm install。'],
    [existsSync(join(o.repoRoot, 'apps', 'web', '.env')), '未找到 apps/web/.env。请从 apps/web/.env.example 复制并配置。'],
  ];
  if (o.mode === 'prod') {
    checks.push([existsSync(join(o.repoRoot, 'apps', 'web', '.next', 'BUILD_ID')), 'prod 模式需要先执行 pnpm --filter @m2v/web build（未找到 apps/web/.next 构建产物）。']);
  }
  for (const [ok, message] of checks) {
    if (!ok) throw new HeadlessError('preflight', message);
  }
}

/** 与 start.ps1 同口径：只接受 FFmpeg 4–8 的 full-shared（python/TorchCodec 拒绝 9.x）。 */
function resolveFfmpeg8Default(env) {
  const candidates = [...FFmpeg_CANDIDATES];
  for (const entry of String(env.PATH ?? '').split(delimiter)) {
    if (entry) candidates.push(entry);
  }
  const seen = new Set();
  for (const dir of candidates) {
    if (!dir || seen.has(dir.toLowerCase())) continue;
    seen.add(dir.toLowerCase());
    const ffmpeg = join(dir, 'ffmpeg.exe');
    const ffprobe = join(dir, 'ffprobe.exe');
    if (!existsSync(ffmpeg) || !existsSync(ffprobe)) continue;
    try {
      if (process.platform === 'win32') {
        const names = readdirSync(dir);
        if (!names.some(name => /^avcodec-\d+\.dll$/i.test(name))) continue;
      }
      const probe = spawnSync(ffmpeg, ['-version'], { encoding: 'utf8', timeout: 10_000, windowsHide: true });
      const major = /ffmpeg version\s+(?:n)?(\d+)\./.exec(String(probe.stdout ?? ''))?.[1];
      if (major && Number(major) >= 4 && Number(major) <= 8) return dir;
    } catch { /* 尝试下一个候选 */ }
  }
  return null;
}

async function readHeartbeatDefault(repoRoot) {
  try {
    const raw = readFileSync(join(repoRoot, 'data', 'worker-heartbeat.json'), 'utf8');
    const heartbeat = JSON.parse(raw);
    if (typeof heartbeat.time !== 'number' || typeof heartbeat.pid !== 'number') return null;
    const ageSeconds = Math.max(0, Math.round((Date.now() - heartbeat.time) / 1000));
    return { pid: heartbeat.pid, ageSeconds, fresh: ageSeconds < WORKER_HEARTBEAT_MAX_AGE_S && isPidAlive(heartbeat.pid) };
  } catch {
    return null;
  }
}

function pythonExe(repoRoot) {
  return process.platform === 'win32'
    ? join(repoRoot, 'services', 'python', '.venv', 'Scripts', 'python.exe')
    : join(repoRoot, 'services', 'python', '.venv', 'bin', 'python');
}

function buildChildEnv(o, deps) {
  const env = { ...process.env };
  env.M2V_DATA_DIR = join(o.repoRoot, 'data');
  env.PORT = String(o.webPort);
  env.PYTHON_SERVICE_URL = `http://127.0.0.1:${o.pythonPort}`;
  // headless 运行期不引入外网请求（契约 §1.5）：关掉 Next 遥测。
  env.NEXT_TELEMETRY_DISABLED = '1';
  const ffmpegDir = deps.resolveFfmpeg(env);
  if (ffmpegDir) env.PATH = `${ffmpegDir}${delimiter}${env.PATH ?? ''}`;
  return { env, ffmpegDir };
}

// ---------------------------------------------------------------- 启动

function spawnRole(role, command, args, spawnOptions, deps) {
  const fd = deps.openLog(spawnOptions.log);
  let child;
  try {
    child = deps.spawn(command, args, {
      cwd: spawnOptions.cwd,
      env: spawnOptions.env,
      stdio: ['ignore', fd, fd],
      windowsHide: true,
    });
  } finally {
    deps.closeLog(fd);
  }
  const exe = process.platform === 'win32' ? '.exe' : '';
  const image = role === 'python' ? `python${exe}` : `node${exe}`;
  return { role, pid: child.pid, image, log: spawnOptions.log, child };
}

/**
 * 完整启动流程：attach/冲突检查 → 前置检查 → 复用判断 → 拉起子进程 → 写 pid 文件 → 等健康。
 * 失败时清理子进程与 pid 文件并抛 HeadlessError（携带日志路径供打印尾部）。
 */
export async function startHeadless(options, injected = {}) {
  const o = options;
  const d = withDefaults(o, injected);
  d.log(`Headless 配置：web=${o.webPort} python=${o.pythonPort} mode=${o.mode} 启动等待=${Math.round(o.timeoutMs / 1000)}s`);

  // 1) web 端口：已有实例 → attach（退出码 0，不重复拉起）；外部占用 → fail fast 报 PID/进程名。
  const existing = await checkExistingInstance(o.webPort, d);
  if (existing.kind === 'attached') {
    const health = existing.health;
    const detail = health.ok ? '健康检查通过' : `健康检查未通过（python=${health.python?.ok ? 'ok' : 'down'} worker=${health.worker?.ok ? 'ok' : 'down'}）`;
    d.log(`已有实例运行于 http://127.0.0.1:${o.webPort}（${detail}），不重复拉起。停止请执行 node scripts/headless.mjs --stop。`);
    return { status: 'attached', health };
  }
  if (existing.kind === 'conflict') {
    const owner = existing.owner;
    throw new HeadlessError(
      'port_conflict',
      `端口 ${o.webPort} 已被 ${owner.image ?? '未知进程'} (PID ${owner.pid ?? '?'}) 占用，且无法确认为知影服务（/api/health 无响应）。若是知影的其他实例，请先执行 node scripts/headless.mjs --stop 或 .\\stop.ps1 后重试。`,
    );
  }

  // 2) 文件前置检查（node_modules / .env / prod 构建产物）。
  await d.preflight(o, d);

  // 3) python 端口：健康则复用，被外部占用 fail fast。
  let reusedPython = false;
  const pythonOwner = await d.probePort(o.pythonPort);
  if (pythonOwner.open) {
    const health = await fetchHealthJson(`http://127.0.0.1:${o.pythonPort}/health`, d.fetchImpl, 3_000);
    if (health) {
      reusedPython = true;
      d.log(`复用已在运行的 Python 服务（http://127.0.0.1:${o.pythonPort}）`);
    } else {
      throw new HeadlessError(
        'port_conflict',
        `端口 ${o.pythonPort} 已被 ${pythonOwner.image ?? '未知进程'} (PID ${pythonOwner.pid ?? '?'}) 占用，且不是知影 Python 服务。`,
      );
    }
  }

  // 4) worker 心跳：新鲜则复用（与 pnpm dev / start.ps1 共存）。
  let reusedWorker = false;
  const heartbeat = await d.readHeartbeat(o.repoRoot);
  if (heartbeat?.fresh) {
    reusedWorker = true;
    d.log(`复用已在运行的渲染 Worker（心跳 ${heartbeat.ageSeconds} 秒前，PID ${heartbeat.pid}）`);
  }

  // 5) python 虚拟环境（未复用时必需）。
  if (!reusedPython && !existsSync(pythonExe(o.repoRoot))) {
    throw new HeadlessError('preflight', '未找到 Python 虚拟环境（services/python/.venv）。请先在 services/python 运行 uv sync --python 3.13 --extra tts。');
  }

  // 6) FFmpeg 4–8（python 拒绝 9.x；找不到直接失败，避免起一个不能合成的服务）。
  const { env, ffmpegDir } = buildChildEnv(o, d);
  if (!ffmpegDir) {
    throw new HeadlessError('preflight', '未找到可用的 FFmpeg 4–8 full-shared（需 ffmpeg.exe、ffprobe.exe 与 avcodec-*.dll）。请设置 M2V_FFMPEG_BIN 指向其 bin 目录，或将 FFmpeg 8 bin 目录加入 PATH。');
  }
  d.log(`FFmpeg：${ffmpegDir}`);

  // 7) 数据库迁移（幂等，与 start.ps1 相同的两步）。
  for (const script of ['migrate-v11.cjs', 'migrate-v16.cjs']) {
    const result = await d.runCommand(process.execPath, [join(o.repoRoot, 'scripts', script)], { cwd: o.repoRoot, timeout: 120_000 });
    if (result.code !== 0) {
      throw new HeadlessError('migration', `数据库迁移失败：${script}（exit ${result.code}）${result.stderr ? `\n${String(result.stderr).trim().slice(-800)}` : ''}`);
    }
  }

  // 启动过程共享状态：子进程提前退出 → 取消健康等待；停止中标记避免重复收尾。
  const state = { childFailure: null, stopping: false };

  // 8) 先写 pid 根记录（缩小 stop 的空窗），再拉起子进程。
  const supervisorImage = process.platform === 'win32' ? 'node.exe' : 'node';
  const basePidState = {
    pid: process.pid,
    image: supervisorImage,
    role: 'supervisor',
    startedAt: new Date().toISOString(),
    mode: o.mode,
    ports: { web: o.webPort, python: o.pythonPort },
    logs: o.paths,
    children: [],
  };
  d.writePidFile(o.pidFile, basePidState);
  const children = [];
  const nextBin = join(o.repoRoot, 'apps', 'web', 'node_modules', 'next', 'dist', 'bin', 'next');
  const tsxBin = join(o.repoRoot, 'apps', 'worker', 'node_modules', 'tsx', 'dist', 'cli.mjs');
  if (!reusedPython) {
    children.push(spawnRole('python', pythonExe(o.repoRoot), ['-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', String(o.pythonPort)], {
      cwd: join(o.repoRoot, 'services', 'python'), env, log: o.paths.python,
    }, d));
  }
  children.push(spawnRole('web', process.execPath, [nextBin, o.mode === 'prod' ? 'start' : 'dev', '--port', String(o.webPort), '--hostname', '127.0.0.1'], {
    cwd: join(o.repoRoot, 'apps', 'web'), env, log: o.paths.web,
  }, d));
  if (!reusedWorker) {
    children.push(spawnRole('worker', process.execPath, [tsxBin, ...(o.mode === 'prod' ? [] : ['watch']), 'src/index.ts'], {
      cwd: join(o.repoRoot, 'apps', 'worker'), env, log: o.paths.worker,
    }, d));
  }
  for (const entry of children) {
    const onExit = (code, signal) => {
      if (state.stopping || state.childFailure) return;
      state.childFailure = { role: entry.role, code, signal };
      d.log(`子进程 ${entry.role} 退出（code=${code} signal=${signal ?? 'n/a'}）`);
    };
    entry.child.on('exit', onExit);
    entry.child.on('error', error => onExit('spawn_error', error.message));
  }

  // 9) 补写完整 pid 记录（含子进程清单，--stop 据此清理残留）。
  d.writePidFile(o.pidFile, {
    ...basePidState,
    children: children.map(({ role, pid, image, log }) => ({ role, pid, image, log })),
  });

  // 10) 等 /api/health 就绪。
  const wait = await waitForHealth({
    url: `http://127.0.0.1:${o.webPort}/api/health`,
    timeoutMs: o.timeoutMs,
    fetchImpl: d.fetchImpl,
    sleep: d.sleep,
    now: d.now,
    isCancelled: () => state.childFailure !== null,
  });
  if (wait.ok) {
    return { status: 'started', children, health: wait.health, state, pidFile: o.pidFile, reused: { python: reusedPython, worker: reusedWorker } };
  }
  state.stopping = true;
  const reason = state.childFailure
    ? `子进程 ${state.childFailure.role} 提前退出（code=${state.childFailure.code} signal=${state.childFailure.signal ?? 'n/a'}）`
    : `等待 http://127.0.0.1:${o.webPort}/api/health 超时（${Math.round(o.timeoutMs / 1000)} 秒未就绪${wait.lastError ? `：${wait.lastError}` : ''}）`;
  await shutdownChildren(children, d);
  d.removeFile(o.pidFile);
  throw new HeadlessError('start_failed', reason, { logs: o.paths });
}

// ---------------------------------------------------------------- 停止

async function shutdownChildren(children, deps) {
  // Windows：子进程与前台进程共享控制台，Ctrl+C 事件已由系统广播给它们（优雅退出）；
  // 等自然退出，超时才强制收尾。POSIX：先发 SIGINT 再等待。
  if (process.platform !== 'win32') {
    for (const entry of children) if (entry.pid) deps.signal(entry.pid, 'SIGINT');
  }
  const deadline = deps.now() + GRACEFUL_STOP_MS;
  while (deps.now() < deadline && children.some(entry => entry.pid && deps.isAlive(entry.pid))) {
    await deps.sleep(200);
  }
  for (const entry of children) {
    if (entry.pid && deps.isAlive(entry.pid)) await deps.killTree(entry.pid);
  }
}

/**
 * 按 pid 文件停进程树：先杀 supervisor 整树（覆盖未记录的孙进程），再补杀残留子进程；
 * pid 缺失/损坏/进程已退出都只清理并返回 0 —— 重复 stop 幂等。
 */
export async function stopHeadless(options, injected = {}) {
  const o = options;
  const d = withDefaults(o, injected);
  if (!d.fileExists(o.pidFile)) {
    d.log('没有正在运行的 headless 实例。');
    return { code: 0, message: 'no_instance', stopped: 0 };
  }
  const state = d.readPidFile(o.pidFile);
  if (!state || typeof state.pid !== 'number') {
    d.removeFile(o.pidFile);
    d.log('headless pid 文件损坏或为空，已清理。');
    return { code: 0, message: 'corrupt_cleaned', stopped: 0 };
  }
  const targets = [
    { pid: state.pid, image: state.image ?? null, role: 'supervisor' },
    ...(Array.isArray(state.children) ? state.children : []).map(child => ({ pid: child.pid, image: child.image ?? null, role: child.role ?? 'child' })),
  ].filter(target => typeof target.pid === 'number');
  const alive = await d.listProcesses();
  const normalize = value => String(value ?? '').toLowerCase().replace(/\.exe$/, '');
  const survivors = targets.filter(target => {
    const image = alive.get(target.pid);
    if (image === undefined) return false;
    if (target.image && normalize(image) !== normalize(target.image)) {
      d.warn(`已跳过 PID ${target.pid}：进程身份已变化（记录 ${target.image}，当前 ${image}）。`);
      return false;
    }
    return true;
  });
  if (survivors.length === 0) {
    d.removeFile(o.pidFile);
    d.log(`实例已退出，已清理残留 pid 文件（${targets.length} 个记录 PID 均已不存在）。`);
    return { code: 0, message: 'stale_cleaned', stopped: 0 };
  }
  const supervisor = survivors.find(target => target.role === 'supervisor');
  if (supervisor) await d.killTree(supervisor.pid);
  let stopped = supervisor ? 1 : 0;
  for (const target of survivors) {
    if (target.role === 'supervisor') continue;
    if (d.isAlive(target.pid)) {
      await d.killPid(target.pid);
      stopped += 1;
    }
  }
  if (supervisor && d.isAlive(supervisor.pid)) await d.killPid(supervisor.pid);
  const deadline = d.now() + 3_000;
  while (d.now() < deadline && survivors.some(target => d.isAlive(target.pid))) await d.sleep(200);
  d.removeFile(o.pidFile);
  d.log(`已停止 headless 实例（清理 ${stopped} 个进程）。`);
  return { code: 0, message: 'stopped', stopped };
}

// ---------------------------------------------------------------- 运行形态

function printReady(o, health, deps, foreground) {
  const worker = health?.worker;
  deps.log('');
  deps.log(`Headless 服务已就绪（${o.mode} 模式${foreground ? '' : '，后台运行'}）`);
  deps.log(`  Web:    http://127.0.0.1:${o.webPort}    健康检查 http://127.0.0.1:${o.webPort}/api/health`);
  deps.log(`  Python: http://127.0.0.1:${o.pythonPort}${health?.python?.python ? `（Python ${health.python.python}）` : ''}`);
  deps.log(`  Worker: ${worker?.ok ? `心跳正常（PID ${worker.pid}，${worker.ageSeconds} 秒前）` : worker?.error ?? '未知'}`);
  deps.log(`  版本:   ${health?.version ?? 'unknown'}`);
  deps.log(`  日志:   data/logs/headless-${o.stamp}.{web,python,worker}.log`);
  deps.log('  停止:   node scripts/headless.mjs --stop');
  if (foreground) deps.log('  按 Ctrl+C 停止全部服务');
}

/** 前台常驻：等信号或子进程意外退出，优雅停整树后返回退出码。 */
function serveChildren(result, o, d) {
  const { children, state } = result;
  return new Promise(done => {
    let finished = false;
    const finish = async (reason, code) => {
      if (finished) return;
      finished = true;
      state.stopping = true;
      d.log(`正在停止：${reason}`);
      await shutdownChildren(children, d);
      d.removeFile(o.pidFile);
      done(code);
    };
    const watcher = setInterval(() => {
      if (state.childFailure && !state.stopping) {
        void finish(`子进程 ${state.childFailure.role} 意外退出`, 1);
      }
    }, 500);
    const onSignal = signal => {
      clearInterval(watcher);
      void finish(signal, 0);
    };
    process.once('SIGINT', () => onSignal('收到 SIGINT（Ctrl+C）'));
    process.once('SIGTERM', () => onSignal('收到 SIGTERM'));
    // 子进程已在启动等待期间退出的场景由 startHeadless 处理；这里只覆盖就绪后的意外退出。
    if (state.childFailure) void finish(`子进程 ${state.childFailure.role} 意外退出`, 1);
  });
}

async function reportFailure(error, o, d) {
  if (error instanceof HeadlessError) {
    d.warn(`启动失败（${error.code}）：${error.message}`);
    if (error.logs) {
      d.log('');
      d.log(d.collectTails(error.logs));
    }
    return 1;
  }
  d.warn(`未预期的错误：${error && error.stack ? error.stack : error}`);
  return 1;
}

/** --supervise：被 --daemon 拉起的后台管理者（真实启动逻辑都在这里）。 */
async function runSupervisor(o, d, injected) {
  try {
    const result = await startHeadless(o, injected);
    if (result.status === 'attached') return 0;
    printReady(o, result.health, d, false);
    return await serveChildren(result, o, d);
  } catch (error) {
    return reportFailure(error, o, d);
  }
}

/** --daemon：父进程只负责拉起 supervisor、等健康、转发结果；自身快速退出。 */
async function runDaemonParent(o, d, injected) {
  const existing = await checkExistingInstance(o.webPort, d);
  if (existing.kind === 'attached') {
    const health = existing.health;
    const detail = health.ok ? '健康检查通过' : '健康检查未通过';
    d.log(`已有实例运行于 http://127.0.0.1:${o.webPort}（${detail}），不重复拉起。停止请执行 node scripts/headless.mjs --stop。`);
    return 0;
  }
  if (existing.kind === 'conflict') {
    const owner = existing.owner;
    throw new HeadlessError(
      'port_conflict',
      `端口 ${o.webPort} 已被 ${owner.image ?? '未知进程'} (PID ${owner.pid ?? '?'}) 占用，且无法确认为知影服务（/api/health 无响应）。若是知影的其他实例，请先执行 node scripts/headless.mjs --stop 或 .\\stop.ps1 后重试。`,
    );
  }
  const fd = d.openLog(o.paths.supervisor);
  let supervisor;
  try {
    supervisor = d.spawn(process.execPath, [
      SCRIPT_PATH, '--supervise', '--stamp', o.stamp, '--timeout', String(Math.round(o.timeoutMs / 1000)),
    ], {
      cwd: o.repoRoot,
      env: { ...process.env },
      detached: true,
      stdio: ['ignore', fd, fd],
      windowsHide: true,
    });
  } finally {
    d.closeLog(fd);
  }
  supervisor.unref?.();
  let exited = null;
  supervisor.on('exit', code => { exited = { code: code ?? 1 }; });
  supervisor.on('error', error => { exited = { code: 1, error: error.message }; });

  const wait = await waitForHealth({
    url: `http://127.0.0.1:${o.webPort}/api/health`,
    timeoutMs: o.timeoutMs,
    fetchImpl: d.fetchImpl,
    sleep: d.sleep,
    now: d.now,
    isCancelled: () => exited !== null,
  });
  if (wait.ok) {
    printReady(o, wait.health, d, false);
    return 0;
  }
  if (exited) {
    if (exited.error) d.warn(`supervisor 启动失败：${exited.error}`);
    d.log(`supervisor 已退出（code=${exited.code}），输出：`);
    d.log(d.readTail(o.paths.supervisor, 60));
    return exited.code || 1;
  }
  d.warn(`启动等待超时（${Math.round(o.timeoutMs / 1000)} 秒未就绪），正在停止已拉起的服务…`);
  await stopHeadless(o, injected);
  d.log(d.collectTails(o.paths));
  d.log(d.readTail(o.paths.supervisor, 40));
  return 1;
}

function usage() {
  return [
    '用法：node scripts/headless.mjs [选项]',
    '',
    '无界面启动知影服务（python + web + worker），不打开浏览器、无 UI 交互跑完整业务流程。',
    '',
    '选项：',
    '  --daemon         后台运行（写 data/tmp/headless.pid）',
    '  --stop           停止由 --daemon 启动的实例（幂等，可重复执行）',
    '  --timeout <秒>   启动健康等待上限，5–7200（默认 180）',
    '  --help, -h       显示本帮助',
    '',
    '环境变量：',
    '  ZHIYING_HEADLESS_WEB_PORT       Web 端口（默认 3000）',
    '  ZHIYING_HEADLESS_PYTHON_PORT    Python 端口（默认 8000）',
    '  ZHIYING_HEADLESS_MODE           dev | prod（默认 dev；prod 需先 pnpm --filter @m2v/web build）',
    '  ZHIYING_HEADLESS_START_TIMEOUT  启动等待秒数（默认 180）',
    '  M2V_FFMPEG_BIN                  FFmpeg 4–8 full-shared 的 bin 目录',
    '',
    '完整文档见 HEADLESS.md；健康检查 http://127.0.0.1:<web端口>/api/health',
  ].join('\n');
}

export async function main(argv = process.argv.slice(2), env = process.env, injected = {}) {
  let o;
  try {
    o = parseOptions(argv, env, injected.repoRoot ?? defaultRepoRoot());
  } catch (error) {
    const message = error instanceof HeadlessError ? error.message : String(error);
    (injected.warn ?? console.error)(`配置错误：${message}`);
    return 1;
  }
  if (o.help) {
    (injected.log ?? console.log)(usage());
    return 0;
  }
  const d = withDefaults(o, injected);
  try {
    if (o.stop) {
      const result = await stopHeadless(o, injected);
      return result.code;
    }
    if (o.supervise) return await runSupervisor(o, d, injected);
    if (o.daemon) return await runDaemonParent(o, d, injected);
    const result = await startHeadless(o, injected);
    if (result.status === 'attached') return 0;
    printReady(o, result.health, d, true);
    return await serveChildren(result, o, d);
  } catch (error) {
    return await reportFailure(error, o, d);
  }
}

const invokedDirectly = process.argv[1] && resolvePath(process.argv[1]) === SCRIPT_PATH;
if (invokedDirectly) {
  main().then(code => {
    process.exitCode = code;
    // 未引用的定时器（如 fetch keep-alive）可能短暂拖住事件循环；确保 CLI 在 3 秒内退出。
    const timer = setTimeout(() => process.exit(code), 3_000);
    timer.unref();
  });
}
