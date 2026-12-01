import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** 单项探测上限：5 秒超时后降级为标记返回，/api/health 自身永不抛错（#346）。 */
const PROBE_TIMEOUT_MS = 5_000;
/** 渲染 Worker 每 5 秒写一次心跳；超过 20 秒视为失效（与环境页 /api/environment 口径一致）。 */
const WORKER_HEARTBEAT_MAX_AGE_S = 20;

type Heartbeat = { time?: number; pid?: number; busy?: boolean };

type PythonHealth = {
  ok: boolean;
  url: string;
  python?: string | null;
  tts?: boolean | null;
  ttsModels?: boolean | null;
  torchcodec?: boolean | null;
  ffmpeg?: boolean | null;
  ffmpegCompatible?: boolean | null;
  error?: string;
  timeout?: boolean;
};

type WorkerHealth = {
  ok: boolean;
  pid?: number | null;
  ageSeconds?: number | null;
  busy?: boolean;
  error?: string;
};

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** 复用 Python 服务现有 /health；网络失败/超时只降级标记，不抛错。 */
async function probePython(): Promise<PythonHealth> {
  const base = (process.env.PYTHON_SERVICE_URL ?? 'http://127.0.0.1:8000').replace(/\/+$/, '');
  const url = `${base}/health`;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS), cache: 'no-store' });
    if (!response.ok) return { ok: false, url, error: `HTTP ${response.status}` };
    const data = await response.json() as Record<string, unknown>;
    const pick = (key: string) => typeof data[key] === 'boolean' ? data[key] as boolean : null;
    return {
      ok: data.ok !== false,
      url,
      python: typeof data.python === 'string' ? data.python : null,
      tts: pick('tts'),
      ttsModels: pick('ttsModels'),
      torchcodec: pick('torchcodec'),
      ffmpeg: pick('ffmpeg'),
      ffmpegCompatible: pick('ffmpegCompatible'),
      ...(data.ok === false ? { error: 'Python 服务报告 not ok' } : {}),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, url, error: message, timeout: /timeout|aborted/i.test(message) };
  }
}

/** 渲染 Worker 探测走既有心跳文件（worker 每 5 秒写 data/worker-heartbeat.json）。 */
async function probeWorker(): Promise<WorkerHealth> {
  const heartbeatPath = resolve(process.cwd(), '../../data/worker-heartbeat.json');
  let heartbeat: Heartbeat;
  try {
    heartbeat = JSON.parse(await readFile(heartbeatPath, 'utf8')) as Heartbeat;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, error: code === 'ENOENT' ? '未检测到 Worker 心跳（渲染 Worker 未运行）' : `无法读取 Worker 心跳：${message}` };
  }
  if (typeof heartbeat.time !== 'number') return { ok: false, error: 'Worker 心跳文件格式无效' };
  const ageSeconds = Math.max(0, Math.round((Date.now() - heartbeat.time) / 1000));
  const pid = typeof heartbeat.pid === 'number' ? heartbeat.pid : null;
  if (ageSeconds >= WORKER_HEARTBEAT_MAX_AGE_S) return { ok: false, pid, ageSeconds, error: `Worker 心跳已过期（${ageSeconds} 秒前）` };
  if (pid === null || !processAlive(pid)) return { ok: false, pid, ageSeconds, error: `Worker 心跳进程 PID ${pid ?? '未知'} 已不存在（遗留心跳）` };
  return { ok: true, pid, ageSeconds, busy: heartbeat.busy === true };
}

async function readVersion(): Promise<string> {
  try {
    const raw = await readFile(resolve(process.cwd(), 'package.json'), 'utf8');
    return (JSON.parse(raw) as { version?: string }).version ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

function webHealth() {
  return { ok: true, pid: process.pid, port: Number(process.env.PORT) || 3000 };
}

/**
 * 聚合健康检查（#346）：web 自身 + Python /health + Worker 心跳 + 版本。
 * 所有探测各自 5 秒超时并降级为标记，聚合自身异常也返回 ok:false 的降级体，绝不 500。
 */
export async function GET() {
  try {
    const [python, worker] = await Promise.all([probePython(), probeWorker()]);
    const web = webHealth();
    const version = await readVersion();
    return Response.json({
      ok: web.ok && python.ok && worker.ok,
      checkedAt: new Date().toISOString(),
      web,
      python,
      worker,
      version,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return Response.json({
      ok: false,
      degraded: true,
      error: message,
      checkedAt: new Date().toISOString(),
      web: webHealth(),
      python: { ok: false, url: (process.env.PYTHON_SERVICE_URL ?? 'http://127.0.0.1:8000').replace(/\/+$/, '') + '/health', error: '健康聚合失败' },
      worker: { ok: false, error: '健康聚合失败' },
      version: 'unknown',
    });
  }
}
