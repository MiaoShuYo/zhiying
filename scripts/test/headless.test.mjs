/**
 * headless.mjs 单测（V1.9.3 #346）：mock 子进程/端口探测/健康检查，不真起服务。
 * 覆盖契约要求的四个面：pid 生命周期、端口冲突、stop 幂等、健康等待超时；另覆盖配置校验。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { HeadlessError, parseOptions, startHeadless, stopHeadless, waitForHealth } from '../headless.mjs';

const silent = { log() {}, warn() {} };

function tempRepo() {
  return mkdtempSync(join(tmpdir(), 'm2v-headless-'));
}

/** 最小可过 preflight 的仓库骨架：node_modules、apps/web/.env、python venv 可执行文件。 */
function fakeRepo() {
  const repo = tempRepo();
  mkdirSync(join(repo, 'node_modules'), { recursive: true });
  mkdirSync(join(repo, 'apps', 'web'), { recursive: true });
  writeFileSync(join(repo, 'apps', 'web', '.env'), 'DATABASE_URL=file:../../../data/m2v.db\n', 'utf8');
  const pythonExe = process.platform === 'win32'
    ? join(repo, 'services', 'python', '.venv', 'Scripts', 'python.exe')
    : join(repo, 'services', 'python', '.venv', 'bin', 'python');
  mkdirSync(dirname(pythonExe), { recursive: true });
  writeFileSync(pythonExe, '', 'utf8');
  return repo;
}

class FakeChild extends EventEmitter {
  constructor(pid) {
    super();
    this.pid = pid;
    this.stdout = new EventEmitter();
    this.stderr = new EventEmitter();
  }
}

function expectConfigError(run, pattern) {
  try {
    run();
    assert.fail('应当抛出配置错误');
  } catch (error) {
    assert.ok(error instanceof HeadlessError, `期望 HeadlessError，实际：${error}`);
    assert.equal(error.code, 'config');
    assert.match(error.message, pattern);
  }
}

const healthyBody = () => ({
  ok: true,
  web: { ok: true, port: 3000 },
  python: { ok: true, python: '3.13.3' },
  worker: { ok: true, pid: 42, ageSeconds: 1 },
  version: '0.1.0',
});

test('配置校验：非法端口/模式/参数立即报错，默认值正确', () => {
  const repo = tempRepo();
  expectConfigError(() => parseOptions([], { ZHIYING_HEADLESS_WEB_PORT: 'abc' }, repo), /ZHIYING_HEADLESS_WEB_PORT/);
  expectConfigError(() => parseOptions([], { ZHIYING_HEADLESS_PYTHON_PORT: '70000' }, repo), /ZHIYING_HEADLESS_PYTHON_PORT/);
  expectConfigError(() => parseOptions([], { ZHIYING_HEADLESS_MODE: 'staging' }, repo), /ZHIYING_HEADLESS_MODE/);
  expectConfigError(() => parseOptions(['--bogus'], {}, repo), /未知参数/);
  expectConfigError(() => parseOptions([], { ZHIYING_HEADLESS_WEB_PORT: '8000', ZHIYING_HEADLESS_PYTHON_PORT: '8000' }, repo), /不能相同/);
  const ok = parseOptions([], {}, repo);
  assert.equal(ok.webPort, 3000);
  assert.equal(ok.pythonPort, 8000);
  assert.equal(ok.mode, 'dev');
  assert.equal(ok.timeoutMs, 180_000);
  assert.match(ok.pidFile, /headless\.pid$/);
  assert.match(ok.paths.web, /headless-.*\.web\.log$/);
});

test('#346 端口冲突：web 端口被外部占用时 fail fast 并报 PID 与进程名', async () => {
  const opts = parseOptions([], {}, tempRepo());
  await assert.rejects(
    () => startHeadless(opts, {
      ...silent,
      probePort: async () => ({ open: true, pid: 4242, image: 'node.exe' }),
      fetchImpl: async () => { throw new Error('ECONNREFUSED'); },
    }),
    error => {
      assert.ok(error instanceof HeadlessError);
      assert.equal(error.code, 'port_conflict');
      assert.match(error.message, /4242/);
      assert.match(error.message, /node\.exe/);
      return true;
    },
  );
});

test('#346 共存：已有健康实例时 attach 返回，不拉起任何进程', async () => {
  const repo = tempRepo();
  const existing = parseOptions([], {}, repo);
  const opts = parseOptions([], { ZHIYING_HEADLESS_OWNER: '4db08a04-421a-40aa-bb1f-d18c88618b60' }, repo);
  assert.notEqual(opts.pidFile, existing.pidFile);
  let spawnCount = 0;
  const result = await startHeadless(opts, {
    ...silent,
    probePort: async () => ({ open: true, pid: 1234, image: 'node.exe' }),
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => healthyBody() }),
    spawn: () => {
      spawnCount += 1;
      throw new Error('attach 时不得拉起进程');
    },
  });
  assert.equal(result.status, 'attached');
  assert.equal(result.health.version, '0.1.0');
  assert.equal(spawnCount, 0);
  await stopHeadless(opts, {
    ...silent,
    fileExists: path => path === existing.pidFile,
    readPidFile: () => assert.fail('must not read an unowned PID file'),
    killTree: () => assert.fail('must not stop an attached instance'),
  });
});

test('#346 pid 生命周期：启动写入 pid 文件（含子进程清单），停止后清理进程与文件', async () => {
  const repo = fakeRepo();
  const opts = parseOptions([], {}, repo);
  const clock = { t: 0 };
  let pidSeq = 5000;
  const spawned = [];
  const startDeps = {
    ...silent,
    probePort: async () => ({ open: false, pid: null, image: null }),
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => healthyBody() }),
    runCommand: async () => ({ code: 0, stdout: '', stderr: '' }),
    resolveFfmpeg: () => 'C:\\fake\\ffmpeg8\\bin',
    readHeartbeat: async () => null,
    spawn: (command, args, spawnOptions) => {
      const child = new FakeChild(pidSeq++);
      spawned.push({ command, args, spawnOptions, child });
      return child;
    },
    now: () => clock.t,
    sleep: async ms => { clock.t += ms; },
  };
  const result = await startHeadless(opts, startDeps);
  assert.equal(result.status, 'started');
  assert.equal(spawned.length, 3, '默认应拉起 python + web + worker 三个子进程');
  assert.ok(spawned[0].command.endsWith(`python${process.platform === 'win32' ? '.exe' : ''}`), 'python 应使用 venv 可执行文件');
  assert.ok(spawned[1].args.some(arg => arg === 'dev'), 'dev 模式应使用 next dev');
  assert.ok(spawned[2].args.includes('watch'), 'dev 模式 worker 应使用 tsx watch');
  assert.equal(spawned[1].spawnOptions.env.PORT, '3000', 'web 子进程应拿到 PORT');
  assert.equal(spawned[1].spawnOptions.env.PYTHON_SERVICE_URL, 'http://127.0.0.1:8000', 'web 子进程应拿到 PYTHON_SERVICE_URL');
  assert.equal(spawned[1].spawnOptions.env.NEXT_TELEMETRY_DISABLED, '1', 'headless 运行期关闭 Next 遥测');

  const state = JSON.parse(readFileSync(opts.pidFile, 'utf8'));
  assert.equal(state.role, 'supervisor');
  assert.equal(state.pid, process.pid);
  assert.equal(state.children.length, 3);
  assert.deepEqual(state.children.map(child => child.role), ['python', 'web', 'worker']);
  assert.deepEqual(
    state.children.map(child => child.log),
    [opts.paths.python, opts.paths.web, opts.paths.worker],
    'pid 文件应记录每个子进程的日志路径',
  );
  assert.equal(state.ports.web, 3000);
  assert.equal(state.ports.python, 8000);

  // 停止：mock 进程表与 kill，验证先杀 supervisor 整树、随后移除 pid 文件。
  const alive = new Map(state.children.map(child => [child.pid, child.image]));
  alive.set(state.pid, state.image);
  const kills = [];
  const stopDeps = {
    ...silent,
    listProcesses: async () => new Map(alive),
    killTree: async pid => {
      kills.push(['tree', pid]);
      alive.delete(pid);
      for (const child of state.children) alive.delete(child.pid);
    },
    killPid: async pid => {
      kills.push(['pid', pid]);
      alive.delete(pid);
    },
    isAlive: pid => alive.has(pid),
    now: () => clock.t,
    sleep: async ms => { clock.t += ms; },
  };
  const stopped = await stopHeadless(opts, stopDeps);
  assert.equal(stopped.code, 0);
  assert.equal(stopped.message, 'stopped');
  assert.ok(kills.some(([kind, pid]) => kind === 'tree' && pid === state.pid), '应通过 taskkill /T 停 supervisor 整树');
  assert.equal(alive.size, 0, '停止后不应残留进程');
  assert.ok(!existsSync(opts.pidFile), '停止后 pid 文件必须删除');
});

test('#346 stop 幂等：无 pid 文件、残留 pid、损坏文件均返回 0 且可重复执行', async () => {
  const opts = parseOptions([], {}, tempRepo());
  const noProcess = async () => new Map();

  const first = await stopHeadless(opts, { ...silent, listProcesses: noProcess });
  assert.equal(first.code, 0);
  assert.equal(first.message, 'no_instance');

  mkdirSync(dirname(opts.pidFile), { recursive: true });
  writeFileSync(opts.pidFile, JSON.stringify({
    pid: 999_999,
    image: 'node.exe',
    children: [{ pid: 999_998, image: 'python.exe', role: 'python' }],
  }), 'utf8');
  const stale = await stopHeadless(opts, { ...silent, listProcesses: noProcess });
  assert.equal(stale.code, 0);
  assert.equal(stale.message, 'stale_cleaned');
  assert.ok(!existsSync(opts.pidFile), '残留 pid 文件应被自动清理');

  const again = await stopHeadless(opts, { ...silent, listProcesses: noProcess });
  assert.equal(again.code, 0);
  assert.equal(again.message, 'no_instance');

  writeFileSync(opts.pidFile, '{not-json', 'utf8');
  const corrupt = await stopHeadless(opts, { ...silent, listProcesses: noProcess });
  assert.equal(corrupt.code, 0);
  assert.equal(corrupt.message, 'corrupt_cleaned');
  assert.ok(!existsSync(opts.pidFile));
});

test('#346 健康等待超时：waitForHealth 返回 timedOut 而不抛错', async () => {
  const clock = { t: 0 };
  const result = await waitForHealth({
    url: 'http://127.0.0.1:39999/api/health',
    timeoutMs: 100,
    intervalMs: 20,
    fetchImpl: async () => { throw new Error('ECONNREFUSED'); },
    now: () => clock.t,
    sleep: async ms => { clock.t += ms; },
  });
  assert.equal(result.ok, false);
  assert.equal(result.timedOut, true);
  assert.equal(result.cancelled, false);
  assert.ok(result.elapsedMs >= 100, `应等待至少 100ms，实际 ${result.elapsedMs}`);
  assert.match(result.lastError, /ECONNREFUSED/);
});

test('#346 启动健康等待超时：清理子进程与 pid 文件并抛 start_failed', async () => {
  const repo = fakeRepo();
  const opts = { ...parseOptions([], {}, repo), timeoutMs: 60 };
  const clock = { t: 0 };
  const spawned = [];
  const alive = new Set();
  const deps = {
    ...silent,
    probePort: async () => ({ open: false, pid: null, image: null }),
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: false, python: { ok: false }, worker: { ok: false } }) }),
    runCommand: async () => ({ code: 0, stdout: '', stderr: '' }),
    resolveFfmpeg: () => 'C:\\fake\\ffmpeg8\\bin',
    readHeartbeat: async () => null,
    spawn: () => {
      const child = new FakeChild(6000 + spawned.length);
      spawned.push(child);
      alive.add(child.pid);
      return child;
    },
    isAlive: pid => alive.has(pid),
    killTree: async pid => { alive.delete(pid); },
    killPid: async pid => { alive.delete(pid); },
    now: () => clock.t,
    sleep: async ms => { clock.t += ms; },
  };
  await assert.rejects(
    () => startHeadless(opts, deps),
    error => {
      assert.ok(error instanceof HeadlessError);
      assert.equal(error.code, 'start_failed');
      assert.match(error.message, /超时/);
      assert.ok(error.logs?.web, '错误应携带日志路径供打印尾部');
      return true;
    },
  );
  assert.equal(spawned.length, 3);
  assert.equal(alive.size, 0, '超时后必须清理全部子进程');
  assert.ok(!existsSync(opts.pidFile), '超时后必须清理 pid 文件');
});

test('#346 子进程提前退出：取消健康等待并按 start_failed 处理', async () => {
  const repo = fakeRepo();
  const opts = { ...parseOptions([], {}, repo), timeoutMs: 60_000 };
  const clock = { t: 0 };
  const spawned = [];
  const deps = {
    ...silent,
    probePort: async () => ({ open: false, pid: null, image: null }),
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ ok: false }) }),
    runCommand: async () => ({ code: 0, stdout: '', stderr: '' }),
    resolveFfmpeg: () => 'C:\\fake\\ffmpeg8\\bin',
    readHeartbeat: async () => null,
    spawn: () => {
      const child = new FakeChild(7000 + spawned.length);
      spawned.push(child);
      // 第一个子进程（python）立即失败，模拟 uvicorn 起不来。
      if (spawned.length === 1) queueMicrotask(() => child.emit('exit', 1, null));
      return child;
    },
    isAlive: () => false,
    killTree: async () => {},
    killPid: async () => {},
    now: () => clock.t,
    sleep: async ms => { clock.t += ms; },
  };
  await assert.rejects(
    () => startHeadless(opts, deps),
    error => {
      assert.ok(error instanceof HeadlessError);
      assert.equal(error.code, 'start_failed');
      assert.match(error.message, /python 提前退出/);
      return true;
    },
  );
  assert.ok(!existsSync(opts.pidFile));
});
