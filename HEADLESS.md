# Headless 无界面运行（V1.9.3 · #346）

无需打开浏览器即可运行知影的完整业务服务：一条命令拉起 **Python 服务（默认 8000）+ Web 服务（默认 3000）+ 渲染 Worker**，不弹窗口、不依赖任何 UI 交互，即可通过 API / MCP 完成「创建项目 → 分镜 → 语音 → 渲染 → 导出」全流程。

> **口径说明**：业务 API 的宿主仍是 Next Web 服务（页面与 API 同进程）。这里的「无界面」指**不打开浏览器、无 UI 交互**即可跑完整流程；Web 服务作为纯 API 宿主仍需运行。把业务 API 迁出 Next 属重构级工程，不在本版本范围。

## 快速开始

前置（与页面模式相同，只需一次）：

```powershell
pnpm install
pnpm --filter @m2v/web db:push
Copy-Item apps\web\.env.example apps\web\.env   # 如尚未配置
# services/python 需已 uv sync --python 3.13 --extra tts
```

前台启动（Ctrl+C 优雅停止全部服务）：

```powershell
node scripts/headless.mjs
```

后台启动（写 `data\tmp\headless.pid`，立即返回）：

```powershell
node scripts/headless.mjs --daemon
```

停止（幂等，可重复执行；残留 pid 自动清理）：

```powershell
node scripts/headless.mjs --stop
```

## 配置

### 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `ZHIYING_HEADLESS_WEB_PORT` | `3000` | Web 服务端口 |
| `ZHIYING_HEADLESS_PYTHON_PORT` | `8000` | Python 服务端口 |
| `ZHIYING_HEADLESS_MODE` | `dev` | `dev` 用 `next dev`；`prod` 用 `next start`（需先 `pnpm --filter @m2v/web build`） |
| `ZHIYING_HEADLESS_START_TIMEOUT` | `180` | 启动健康等待上限（秒，5–7200） |
| `M2V_FFMPEG_BIN` | — | FFmpeg 4–8 full-shared 的 `bin` 目录（见故障排查） |

### 命令行参数

| 参数 | 说明 |
| --- | --- |
| `--daemon` | 后台运行，写 `data\tmp\headless.pid` |
| `--stop` | 停止 `--daemon` 启动的实例（幂等） |
| `--timeout <秒>` | 覆盖启动健康等待上限 |
| `--help`, `-h` | 显示帮助 |

Web 与 Python 端口不能相同；非法端口/模式会立即报配置错误并以退出码 1 结束。

### 退出码

| 退出码 | 含义 |
| --- | --- |
| `0` | 启动成功；或检测到**已有健康实例**（attach，不重复拉起）；或 `--stop` 成功/无实例可停 |
| `1` | 配置错误、端口冲突、前置条件缺失、启动健康等待超时、子进程提前退出 |

## 健康检查

```powershell
Invoke-RestMethod http://127.0.0.1:3000/api/health
```

聚合响应（所有探测各自 5 秒超时并降级为标记，接口本身不抛 500）：

```json
{
  "ok": true,
  "checkedAt": "2026-11-30T22:30:00.000Z",
  "web": { "ok": true, "pid": 12345, "port": 3000 },
  "python": { "ok": true, "url": "http://127.0.0.1:8000/health", "python": "3.13.3", "tts": true, "ffmpegCompatible": true },
  "worker": { "ok": true, "pid": 23456, "ageSeconds": 1, "busy": false },
  "version": "0.1.0"
}
```

- `python`：复用 Python 服务现有 `GET /health`。
- `worker`：读 `data/worker-heartbeat.json`（每 5 秒写入）；心跳超过 20 秒或 PID 已不存在即 `ok: false`。
- 启动流程会轮询该接口直到 `ok: true`（默认上限 180 秒）；超时退出码非 0，并打印各服务日志尾部。

## 日志

| 文件 | 内容 |
| --- | --- |
| `data/logs/headless-<时间戳>.web.log` | Web（next dev / next start）输出 |
| `data/logs/headless-<时间戳>.python.log` | Python（uvicorn）输出 |
| `data/logs/headless-<时间戳>.worker.log` | 渲染 Worker 输出 |
| `data/logs/headless-<时间戳>.supervisor.log` | `--daemon` 管理进程输出（含就绪/失败摘要） |

## 与页面模式共存

Headless 与 `pnpm dev`、`start.ps1` 使用**同一数据目录与数据库**（`data/`），因此：

- 已有健康实例（无论由谁启动）时，`node scripts/headless.mjs` 会输出「已有实例运行于 <地址>」并以退出码 0 结束，**不重复拉起**。
- 端口被**非知影进程**占用时，启动立即失败并打印占用的 **PID 与进程名**。
- Python 端口已有健康的 Python 服务、或 Worker 心跳新鲜时，headless 会**复用**它们，只拉起缺少的部分。
- 页面模式继续可用；`--stop` 只停止 headless 自己启动的进程树（按 pid 文件记录，身份不匹配的 PID 会跳过）。

## MCP 在 headless 下接入

Headless 启动后，MCP Server（`apps/mcp`，stdio 传输）通过 HTTP 调用 headless 的 Web API，无需打开页面：

```powershell
# 1) 启动 headless（前台或 --daemon 均可）
node scripts/headless.mjs --daemon

# 2) 确认健康
Invoke-RestMethod http://127.0.0.1:3000/api/health

# 3) 运行 MCP Server（token 必填，缺失会立即退出）
$env:ZHIYING_API_BASE = 'http://127.0.0.1:3000'   # 指向 headless 的 web 端口；默认值即 3000
$env:ZHIYING_MCP_TOKEN = '<你的 token>'
pnpm --filter @m2v/mcp dev
```

- 使用自定义 `ZHIYING_HEADLESS_WEB_PORT` 时，`ZHIYING_API_BASE` 必须改成对应端口，例如 `http://127.0.0.1:3100`。
- MCP 与页面调用的是**同一批 REST API**，业务行为、权限与异常处理天然一致；工具清单见 [apps/mcp/TOOLS.md](apps/mcp/TOOLS.md)。
- Web API 本身不加认证（本地 127.0.0.1 单用户）；MCP 侧通过 `ZHIYING_MCP_TOKEN` 校验，轮换 token = 改环境变量后重启。
- headless 运行期不引入外网请求（Next 遥测已通过 `NEXT_TELEMETRY_DISABLED=1` 关闭；模型下载除外，为既有边界）。

## 故障排查

| 现象 | 原因与处理 |
| --- | --- |
| `端口 3000 已被 xxx (PID n) 占用` | 端口被其他程序占用；按提示停止该进程，或先执行 `node scripts/headless.mjs --stop` / `.\stop.ps1` |
| `已有实例运行于 http://...` | 已有健康实例在跑（attach 语义），退出码 0；要重启先 `--stop` |
| `未找到可用的 FFmpeg 4–8 full-shared` | 本机 PATH 中的 FFmpeg 为 9.x 会被 Python 拒绝（TorchCodec 仅支持 4–8）。将 FFmpeg 8 full-shared 的 `bin` 目录设为 `M2V_FFMPEG_BIN`，或置于 PATH 最前 |
| `等待 http://127.0.0.1:3000/api/health 超时` | 启动失败会打印 `data/logs/headless-<时间戳>.*.log` 尾部；常见为 `.env` 缺失、Python 依赖未装、`pnpm install` 未执行 |
| `未找到 Python 虚拟环境` | 在 `services/python` 执行 `uv sync --python 3.13 --extra tts` |
| `prod 模式需要先执行 pnpm --filter @m2v/web build` | `ZHIYING_HEADLESS_MODE=prod` 要求已有构建产物；先执行构建或改用 `dev` |
| dev 运行期间执行 `next build` 后 Web 异常 | dev 模式占用并热改写 `apps/web/.next`，并行 build 会互相破坏产物；build/prod 切换前先 `node scripts/headless.mjs --stop`，build 完再起 |
| 分镜生成报 Ollama 失败 | Headless 不管理 Ollama；生成分镜前需自行启动 Ollama 并确认 `OLLAMA_BASE_URL` |
| `/align`（字幕对齐）挂起、长时间无响应 | 净化/无网环境未设 HF 缓存变量时，对齐模型会卡在下载等待；预设 `HF_HOME`/`HF_HUB_CACHE` 指向已有缓存，或有缓存时设 `HF_HUB_OFFLINE=1` |
| `子进程 web 意外退出` | Web 进程崩溃后 headless 会整体收尾并以退出码 1 结束；查看 `headless-<时间戳>.web.log` |
| pid 文件残留（`data\tmp\headless.pid`） | 再次执行 `node scripts/headless.mjs --stop` 会自动清理；进程已退出时输出「已清理残留 pid 文件」 |

## 相关命令速查

```powershell
node scripts/headless.mjs            # 前台启动（Ctrl+C 停止）
node scripts/headless.mjs --daemon   # 后台启动
node scripts/headless.mjs --stop     # 停止后台实例（幂等）
node scripts/headless.mjs --help     # 帮助
node --test scripts/test/headless.test.mjs   # headless 单测（不真起服务）
```
