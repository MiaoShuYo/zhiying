<p align="center">
  <img src="apps/web/public/brand/zhiying-logo.svg" alt="知影 Local Studio" width="292">
</p>

# 知影：本地 AI 知识视频生成器

语言版本：[简体中文](README.md) · [English](README.en.md) · [日本語](README.ja.md)

知影把文档和文字整理成可编辑的讲解视频项目。它使用本机 Ollama 生成讲稿与分镜、F5-TTS 生成旁白，再由 Remotion 和 FFmpeg 导出视频。资料、项目、音频和视频默认保存在本机。

## 功能

- **导入资料：** 支持 PDF、PPTX、Markdown、粘贴文本和无需登录的公开网页。生成分镜前可以检查和修改抽取内容；扫描版 PDF 可选用 Tesseract OCR。PPTX 可重建画面，也可保留原页。
- **生成和编辑分镜：** 支持标题、正文、要点、表格、图表、流程图、对比、时间线、公式、图片和代码讲解场景。可编辑场景、旁白、时长和版式，使用模板、视觉风格及品牌套件，并实时预览。代码场景支持聚焦、逐步构建、差异对比和执行轨迹等讲解方式。
- **生成旁白和字幕：** 可用参考音频建立声音档案，通过本机 F5-TTS 合成语音；可调整语速和停顿、试听并修正中文读音。逐词字幕可编辑并导出为 SRT、VTT 或 ASS。
- **制作和导出视频：** 支持横屏 16:9 与竖屏 9:16、背景音乐、片头片尾和转场，导出 1080p H.264 MP4，也可先导出 540p 草稿。导出前可检查素材、字幕、语音和成片；交付包可包含视频、字幕、封面和项目备份。
- **管理项目和任务：** 项目自动保存到本机，可创建快照和 `.m2v` 备份并恢复为新项目。任务中心显示进度、错误和日志，适用的任务可暂停、恢复或重试。
- **自动化操作：** 提供无浏览器的 Headless 服务启动方式和 MCP 工具，可通过 API/MCP 执行项目制作流程。详见 [Headless 说明](HEADLESS.md) 和 [MCP 工具目录](apps/mcp/TOOLS.md)。

## 基本流程

1. 新建项目，导入资料并复核抽取结果。
2. 生成故事板，编辑分镜、画面和旁白。
3. 生成语音与字幕，在预览中检查节奏和排版。
4. 通过导出前检查，渲染并下载 MP4。
5. 按需检查成片、生成交付包或备份项目。

## 安装与本地运行

Windows 完整安装包 `v1.9.4` 已发布在 [GitHub Releases](https://github.com/MiaoShuYo/zhiying/releases)。安装包约 3.58 GB，超过 GitHub 单个 Release 资产 2 GiB 的限制，因此分为 `Zhiying-Setup.exe.part01` 和 `Zhiying-Setup.exe.part02`。下载这两个分段、`join-zhiying-installer.ps1` 与 `Zhiying-Setup.exe.sha256` 并放在同一目录，再运行以下命令。脚本会重组安装包并校验大小与 SHA-256：

```powershell
powershell -ExecutionPolicy Bypass -File .\join-zhiying-installer.ps1
```

完成后运行同目录生成的 `Zhiying-Setup.exe` 安装。模型可在安装后通过应用中的模型管理器下载。也可按下方步骤从源码运行完整流程。

### 源码运行要求

| 依赖 | 要求 |
| --- | --- |
| 操作系统 | Windows 10/11，64 位 |
| Node.js / pnpm | Node.js 20.19+；Corepack 管理 pnpm 11.25.0 |
| Python | Python 3.13.x 与 [uv](https://docs.astral.sh/uv/) |
| 大语言模型 | [Ollama](https://ollama.com/download) 与 `qwen3:4b` |
| 视频工具 | FFmpeg 8.x full-shared，包含 `ffmpeg` 和 `ffprobe` |
| Git LFS | 获取仓库中的 F5-TTS 和声码器权重 |

建议至少 16 GB 内存；同时运行 Ollama 和语音合成时建议 32 GB。语音合成可使用 CPU，但会较慢。请为依赖、模型、缓存和导出文件预留足够磁盘空间（建议 25 GB 以上）。

### 安装与启动

先安装表格中的依赖，再在 PowerShell 中执行：

```powershell
git clone https://github.com/MiaoShuYo/zhiying.git
cd zhiying
git lfs install
git lfs pull

corepack enable
corepack prepare pnpm@11.25.0 --activate
Copy-Item apps\web\.env.example apps\web\.env
pnpm install
pnpm db:generate
pnpm db:push

ollama pull qwen3:4b
cd services\python
uv sync --python 3.13 --extra tts
cd ..\..
```

确保 Ollama 已运行，并让 `ffmpeg`、`ffprobe` 可从 `PATH` 找到。然后在仓库根目录启动：

```powershell
.\start.ps1
```

如果 FFmpeg 不在 `PATH`，将它的 `bin` 目录传给启动脚本：

```powershell
.\start.ps1 -FFmpegBin 'D:\Tools\ffmpeg\bin'
```

打开 [http://127.0.0.1:3000](http://127.0.0.1:3000)。Python 服务状态可在 [http://127.0.0.1:8000/health](http://127.0.0.1:8000/health) 查看；运行日志保存在 `logs/`。停止服务：

```powershell
.\stop.ps1
```

`pnpm dev` 只启动 Web 和渲染 Worker；完整制作流程请使用 `start.ps1`，或参阅 [Headless 说明](HEADLESS.md)。

## 本地数据、网络与限制

- 资料解析、分镜生成、语音合成和视频渲染在本机服务中完成。首次安装依赖或模型、下载字幕对齐模型，以及用户主动导入网页或搜索 Wikimedia Commons 图片时需要网络。
- 默认数据目录为仓库下的 `data/`；Web 配置位于 `apps/web/.env`。常用配置包括 `OLLAMA_BASE_URL`、`OLLAMA_MODEL`、`PYTHON_SERVICE_URL` 和 `DATABASE_URL`。
- 网页导入仅支持公开页面，不支持登录内容。扫描 PDF 的 OCR 需要另行安装 Tesseract 及中文、英文语言包；PPTX 保留原页需要 PowerPoint 或 LibreOffice。
- 项目不附带背景音乐库。Commons 图片需由用户选择并遵守对应许可。F5-TTS 基础模型标注为 CC BY-NC 4.0，商用前请核实授权条件。
- AI 生成的讲稿、读音和画面应在导出前人工检查；PPTX 抽取的页码、图片署名等内容也可能需要从旁白中清理。

## 更多文档

- [Headless 无界面运行](HEADLESS.md)
- [MCP 工具目录](apps/mcp/TOOLS.md)
- [Windows 安装器说明](doc/V1.8.0_install.md)
- [Qwen3 4B CPU 基准](docs/benchmarks/qwen3-4b-cpu.md)

常用开发命令：`pnpm typecheck`、`pnpm test`。项目数据库、素材、生成音频、视频和日志不会提交到 Git。
