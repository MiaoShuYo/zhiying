# 知影 MCP 工具映射表（#337）

本文件是 AI 客户端接入知影的权威说明：**页面能力 → API 路由 → MCP 工具 → 参数 → 是否敏感** 逐行对应，不抽样。

生成方式：`pnpm --filter @m2v/mcp tools:md`（表格由 `src/registry.ts` 生成，手工改表格会被覆盖）。

**契约版本：<!-- BEGIN CONTRACT VERSION -->4.3.0<!-- END CONTRACT VERSION -->** —— 变更与迁移说明见 [CHANGELOG.md](CHANGELOG.md)，`tools/list` 同步返回 `contractVersion`，可机器校验的基线在 [contract-baseline.json](contract-baseline.json)。

---

## 1. 接入方式

MCP 传输为 **stdio**，包 `@m2v/mcp`，Node ≥ 20。

```bash
# 必需：非空访问令牌，缺失时服务器拒绝启动（exit 1）
ZHIYING_MCP_TOKEN=请替换成你自己的随机串 \
ZHIYING_API_BASE=http://127.0.0.1:3000 \
pnpm --filter @m2v/mcp start
```

| 环境变量 | 必需 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `ZHIYING_MCP_TOKEN` | **是** | 无 | 访问令牌。空串/纯空白会拒绝启动 |
| `ZHIYING_API_BASE` | 否 | `http://127.0.0.1:3000` | Web 服务地址（页面与全部业务 API 同进程） |
| `ZHIYING_MCP_TIMEOUT_MS` | 否 | `30000` | 单次上游请求超时（1000–600000） |

客户端配置示例（Claude Desktop 等）：

```json
{
  "mcpServers": {
    "zhiying": {
      "command": "pnpm",
      "args": ["--filter", "@m2v/mcp", "start"],
      "env": { "ZHIYING_MCP_TOKEN": "请替换成你自己的随机串" }
    }
  }
}
```

连通性自检（真实客户端，用官方 SDK）：

```bash
ZHIYING_MCP_TOKEN=... node apps/mcp/examples/minimal-client.mjs
```

## 2. 认证边界（如实说明）

- **MCP 侧**：启动必须提供非空 `ZHIYING_MCP_TOKEN`；**每次工具调用都会再次校验**（SHA-256 + `timingSafeEqual` 恒定时间比较）。令牌被清空或在运行期被改动时，请求直接以 `unauthorized` 拒绝，且不会发起任何上游请求。
- **令牌轮换 = 改环境变量并重启本服务器**，没有热更新接口。
- **Web API 侧不加认证**：全部业务 API 宿主在本机 Next 服务上，单用户、绑定 `127.0.0.1`。这是本版本的既有边界，MCP 不会替它补认证。
- **令牌绝不出现在响应、日志或上游请求里**：MCP 不把令牌转发给 Web API（转发给一个不校验它的接口只会多一处泄露点），所有错误消息在离开进程前统一做 `redactToken` 脱敏。

### 2.1 权限档位与注册表（#455）

权利**只由服务端注册表决定**，客户端只能出示令牌、不能自我声明档位。四档阶梯式（每档包含前一档全部能力）：

| 档位 | 能力 | 适用 |
| --- | --- | --- |
| `readonly` | 只读 | 只看进度/项目状态 |
| `export` | 只读 + 导出/下载成品 | 只取成片、字幕、交付包 |
| `readwrite`（**默认**） | + 创建/修改 + 任务执行 | 正常创作客户端，**与 V1.9.3 行为一致，零迁移** |
| `destructive` | + 删除/恢复（confirm 门工具） | 需要删项目/备份/素材的客户端 |

- **注册表**：`data/settings/mcp-tokens.json`（可用 `ZHIYING_MCP_TOKEN_FILE` 覆盖路径）。**只存 SHA-256，不存明文**；文件损坏时失败关闭（全部拒绝），不会退化成放行。
- **撤销即时生效**：每次调用都重读注册表，`revoke` 之后的下一次调用立刻 `unauthorized`（in-flight 请求无法撤回，但其后的动作一律拒绝）。
- **无注册表文件时**保持 V1.9.3 行为：启动令牌 = `readwrite`，旧客户端零迁移。
- **资源归属**：令牌可限定 `projects: [...]`；访问其它项目返回 `forbidden`（跨资源越权）。
- **错误码**：档位不足/越权 → `forbidden`（附 `tier`、`requiredTier`、`capability`）；令牌无效/撤销/过期 → `unauthorized`（附 `reason`）。两者都不含令牌值。

**能力判定规则**：按「该工具**能造成的最大伤害**」归类，不看它的主要用途——所以 `zhiying_source_replace` 在 `invalidateStoryboard=true` 时会作废分镜，整体归入 `delete` 档（含确认门）；`zhiying_project_retry` 的 `mode=restart`、`zhiying_storyboard_save` 的删场景同理。

**一处已裁决的例外**：`zhiying_source_update`（`POST /source`）会触发重新分析并重建分镜，但归 **write 档、无确认门**——因为它表达的意图是「换资料」，分镜重建是重新分析的既定副作用（与页面「使用此正文生成分镜」同一接口），并非客户端主动选择作废分镜；这与 `zhiying_scene_regenerate`（`execute` 档，同样覆盖场景内容）口径一致。PM 已裁决维持现状（2026-12-05），若将来要收紧需按契约升 MAJOR 版本并写迁移说明。

**管理命令**（明文只在签发时显示一次，不落盘）：

```bash
pnpm --filter @m2v/mcp tokens -- issue --name qa --tier readonly --client karenwell [--project <id>] [--ttl 30d]
pnpm --filter @m2v/mcp tokens -- list
pnpm --filter @m2v/mcp tokens -- revoke <token-id>
```

### 2.2 契约版本与兼容策略（#455）

- 当前契约版本见本文件顶部（`contractVersion`，`tools/list` 同步返回）。
- 变更与迁移说明：[CHANGELOG.md](CHANGELOG.md)；**新增字段 = 兼容（MINOR），语义变更 = 必须升主版本（MAJOR）并写迁移说明**。
- 可机器校验的基线：[contract-baseline.json](contract-baseline.json)。测试会双向比对——删工具、改路由、改必填、改类型、收窄枚举、改权限能力都会变红；新增工具未登记基线同样变红（`pnpm --filter @m2v/mcp contract:baseline`）。
- **最近一次破坏性变更**：#368 把 `confirm` 从布尔改为签名令牌（CHANGELOG 2.0.0 有完整迁移说明）；旧写法 `confirm: true` 会被**明确拒绝**并同时返回新令牌，绝不静默当成已确认。

## 3. 统一返回结构

所有工具返回：

```json
{ "ok": true,  "data": { } }
{ "ok": false, "error": { "code": "…", "message": "中文可读消息", "details": { } } }
```

| error.code | 含义 |
| --- | --- |
| `confirmationRequired` | 破坏性操作未通过确认（未提供、已过期、参数被改、跨项目、已重放），附影响面预览与新令牌，**未执行** |
| `invalid_arguments` | 参数校验失败 / 未知工具，`details.errors` 列出全部问题 |
| `unauthorized` | 请求令牌与启动时不一致 |
| `http_error` | 上游返回非 2xx，`details.status` 为状态码，`details.serverCode` 为服务端 code |
| `service_unavailable` | 连不上 `ZHIYING_API_BASE` |
| `timeout` | 上游超时 |
| `internal_error` | 工具执行期异常（消息已脱敏，不含堆栈） |

协议层同时把 `ok:false` 标记为 `isError: true`，客户端两者都能识别。

## 4. 破坏性操作确认（#368 参数绑定 + 时效）

删除项目 / 备份 / 素材、恢复备份、从头重新执行、清空分镜等必须由操作者在**知影页面**确认。MCP 不发出执行请求（只允许为生成预览而读取当前状态），也不会返回可执行的确认令牌：

```jsonc
{ "ok": false, "error": {
  "code": "confirmationRequired",
  "message": "…影响面预览：将永久删除项目「X」…请在知影页面核对影响范围并由操作者执行此操作",
  "details": {
    "impact": { "summary": "…", "affected": ["项目 X", "场景 3 个"] }
  }
} }
```

`confirm: true` 和调用方提供的令牌都不能代替可信审批。确认签名密钥仅存在于服务端实例中，与 `ZHIYING_MCP_TOKEN` 独立；Web 进程重启后旧 Web 令牌失效。

### 与 Web 执行层的关系（两道独立的门）

Web 服务的执行层单独验证参数绑定、有效期和单次使用，并在 `data/audit/audit-*.jsonl` 记录拒绝：

| 路由 | operation |
| --- | --- |
| `DELETE /api/projects/{id}` | `project.delete` |
| `POST /api/projects/{id}/backups`（`action=restore`） | `backup.restore` |
| `POST /api/backups/restore` | `backup.import`（绑定上传归档 SHA-256） |
| `PUT /api/settings/mimo-tts`（地址或默认方案变化） | `settings.mimo_update` |
| `POST /api/settings/mimo-tts/test` | `settings.mimo_test`（绑定已保存的目标地址） |

MCP 遇到 **HTTP 409 `confirmation_required`** 不自动重试，也不透出 Web 令牌。MiMo 配置更新和连接测试统一在知影设置页面操作；发送凭据前会显示目标地址。

计划预览仍可通过 MCP 使用；没有对应确认页面的组合操作（例如自动执行整个预览计划）不会由 MCP 执行，操作者可在页面手动完成相应步骤。

条件敏感的三个工具（只在特定参数下需要确认）：

| 工具 | 需要确认的条件 |
| --- | --- |
| `zhiying_project_retry` | `mode=restart`（从头重新执行，会清空当前分镜） |
| `zhiying_job_retry` | `mode=restart`（忽略片段缓存从头渲染） |
| `zhiying_storyboard_save` | 提交的场景数少于现有场景数，或清空场景（预览会写明删几个） |

## 5. 二进制内容的处理

**硬规则：二进制一律返回 URL，MCP 永不内联资源体。** 凡响应是 MP4 / PNG / ZIP / HTML 文件流的调用，工具都只构造并返回 `{ url, note }`，由本地 Web 服务直接提供字节；客户端用 HTTP GET 自行下载。这样既不会把二进制当 UTF-8 文本读坏，也不会让 stdio 消息被大文件撑爆。

| 能力 | 处理方式 |
| --- | --- |
| 成片视频下载 | `zhiying_output_url` → `{ url }`（不拉流）；元数据用 `zhiying_export_list` 的 `outputPath` |
| 视觉 QA 报告 | `zhiying_visual_qa_report` 不带 `file` → JSON 报告；带 `file`（PNG/HTML）→ `{ url }` |
| 字幕导出 | `zhiying_subtitles_export` → `{ url }`（srt/vtt/ass 文件流，同样不内联） |
| 交付包 ZIP | `zhiying_delivery_get` → JSON 探测（404/409/过期语义保留）+ `url` |
| 备份快照下载 | `zhiying_backup_download_url` → `{ url }`（`?download=` 分支，不拉流） |

`{ url }` 中的地址指向 `ZHIYING_API_BASE`，**需要 Web 服务在运行**才能访问；MCP 侧不校验其可达性。

上传类工具接受 **base64**（`file.name` + `file.base64`），并按类型限流：素材 30MB、参考音频 20MB、备份包 30MB、Logo 10MB。stdio 消息缓冲上限已提到 64MB。超过上限请用页面上传。

### 5.1 长耗时调用（重要）

部分工具的上游是**同步等待的本地推理/IO**，一次调用可能跑几分钟到几十分钟。这些工具默认超时 **600 秒**，其余工具仍是 **30 秒**（服务挂死时快速失败）：

| 默认 600s | 上游在等什么 |
| --- | --- |
| `zhiying_voice_generate` | 逐场景合成 + 字幕对齐（QA 实测单批 111s；`/align` 上游允许 20 分钟） |
| `zhiying_voice_preview` | Python `/synthesize` 同步合成 |
| `zhiying_voice_profile_create` | Python `/voices` 声纹构建 |
| `zhiying_scene_regenerate` | LLM 同步重生成单场景 |
| `zhiying_source_pages_update` | `/extract/pdf/pages` OCR（上游超时 600s） |
| `zhiying_render_start` | 导出前检查 + 渲染估算（大项目较慢） |
| `zhiying_qc_report` | `refresh=1` 时逐场景 ffprobe |
| `zhiying_backup_import` / `zhiying_backup_restore` | 备份包流式读写 / 整项目回滚 |

**每个工具都接受可选 `timeoutMs` 入参**（1000–7200000 毫秒，上限 2 小时，与上游 `PYTHON_SYNTHESIS_IDLE_TIMEOUT_MS` 对齐）。省略时用上表的工具默认值：

```jsonc
// 批量生成 30 个场景的语音，把预算提到 40 分钟
{ "name": "zhiying_voice_generate", "arguments": { "id": "cmx…", "timeoutMs": 2400000 } }
```

**超时 ≠ 任务失败**：MCP 侧超时只是本端停止等待，上游 Web 服务通常仍在继续执行。因此推荐的用法是**触发 → 轮询**，而不是一次阻塞到完成：

```jsonc
// 1) 触发（202 立即返回）
{ "name": "zhiying_render_start",  "arguments": { "id": "cmx…" } }
{ "name": "zhiying_voice_generate", "arguments": { "id": "cmx…" } }

// 2) 轮询 job / 任务列表，直到终态
{ "name": "zhiying_job_get",      "arguments": { "id": "<jobId>" } }
{ "name": "zhiying_task_list",    "arguments": { "projectId": "cmx…" } }
```

`zhiying_render_start`、`zhiying_chapter_retry`、`zhiying_project_create` 本身就是 202 触发型（任务入队即返回），天然适合轮询；`zhiying_voice_generate` 与 `zhiying_scene_regenerate` 是同步型，需要等到返回后才能读结果，超时了就用上面的 job 查询确认实际状态，**不要盲目重发**（会重复合成）。

## 6. 与 V1.9.3 其它 issue 的对接

| Issue | 端点 | 工具 | 状态 |
| --- | --- | --- | --- |
| #339 任务状态机 | `POST /api/jobs/{id}/pause` | `zhiying_job_pause` | 已实装 |
| #339 任务状态机 | `POST /api/jobs/{id}/resume` | `zhiying_job_resume` | 已实装 |
| #339 任务状态机 | `POST /api/jobs/{id}/cancel` | `zhiying_job_cancel` | 已实装（走状态机） |
| #340 断点续跑 | `POST /api/projects/{id}/chapters/{index}/retry` | `zhiying_chapter_retry` | 已实装 |
| #340 断点续跑 | `POST /api/projects/{id}/retry`、`/recover` | `zhiying_project_retry`、`zhiying_project_recover` | 已实装 |
| #346 Headless | `GET /api/health` | `zhiying_health_check` | 已实装 |

Headless 模式下 MCP 接入方式见仓库根 `HEADLESS.md`（由 #346 提供）：把 `ZHIYING_API_BASE` 指向 headless 起的 web 端口即可，其余不变。

## 7. 工具映射表（全量，逐行）

<!-- BEGIN GENERATED TABLE -->
共 **128** 个工具，覆盖 **119** 条 API 路由。

| 页面 / 功能 | API 路由 | MCP 工具 | 参数 | 敏感 |
| --- | --- | --- | --- | --- |
| 首页 dashboard | `GET /api/projects` | `zhiying_project_list` | `q` `status` `sort` `order` `timeoutMs` | 否 |
| 首页 dashboard · 新建视频 | `POST /api/projects` | `zhiying_project_create` | `name` `text` `file` `styleId` `stylePack` `aspectRatio` `importMode` `generationMode` `preferLocalAI` `brandKitId` `timeoutMs` | 否 |
| 首页 dashboard · 项目设置 | `PATCH /api/projects/{id}` | `zhiying_project_rename` | `id` `name` `timeoutMs` | 否 |
| 首页 dashboard · 项目设置 | `DELETE /api/projects/{id}` | `zhiying_project_delete` | `id` `confirm` `timeoutMs` | **是** |
| 项目编辑器 · 通用 | `GET /api/projects/{id}` | `zhiying_project_get` | `id` `timeoutMs` | 否 |
| 项目编辑器 · 失败重试卡片 | `POST /api/projects/{id}/recover` | `zhiying_project_recover` | `id` `timeoutMs` | 否 |
| 项目编辑器 · 失败重试卡片 | `POST /api/projects/{id}/retry` | `zhiying_project_retry` | `id` `mode` `confirm` `timeoutMs` | **条件** |
| 项目编辑器 · 制作方案 | `POST /api/projects/{id}/production-template` | `zhiying_project_apply_template` | `id` `templateId` `applyVoice` `applyScenes` `applyExport` `renderPreset` `overrides` `timeoutMs` | 否 |
| 项目编辑器 · 素材管理 | `GET /api/projects/{id}/storage` | `zhiying_project_storage` | `id` `timeoutMs` | 否 |
| 项目编辑器 · 素材管理 | `DELETE /api/projects/{id}/storage` | `zhiying_project_storage_clean` | `id` `paths` `confirm` `timeoutMs` | **是** |
| 项目编辑器 · 素材管理 | `PATCH /api/projects/{id}/assets (action=restore)` | `zhiying_asset_restore` | `id` `path` `timeoutMs` | 否 |
| 项目编辑器 · 素材管理 | `PATCH /api/projects/{id}/assets (action=purge)` | `zhiying_asset_purge` | `id` `path` `confirm` `timeoutMs` | **是** |
| 项目编辑器 · 素材管理 | `DELETE /api/projects/{id}/assets` | `zhiying_asset_delete` | `id` `path` `confirm` `timeoutMs` | **是** |
| 项目编辑器 · 素材管理 | `GET /api/projects/{id}/assets/usage` | `zhiying_asset_usage` | `id` `timeoutMs` | 否 |
| 项目编辑器 · 来源资料 | `GET /api/projects/{id}/source` | `zhiying_source_get` | `id` `timeoutMs` | 否 |
| 项目编辑器 · 来源资料 | `POST /api/projects/{id}/source` | `zhiying_source_update` | `id` `text` `timeoutMs` | 否 |
| 项目编辑器 · 来源页复核 | `POST /api/projects/{id}/source/pages` | `zhiying_source_pages_update` | `id` `pages` `forceOcr` `timeoutMs` | 否 |
| 项目编辑器 · 故事板 | `PUT /api/projects/{id}/storyboard` | `zhiying_storyboard_save` | `id` `storyboard` `revision` `confirm` `timeoutMs` | **条件** |
| 项目编辑器 · 故事板 | `POST /api/projects/{id}/scenes/{sceneId}/regenerate` | `zhiying_scene_regenerate` | `id` `sceneId` `timeoutMs` | 否 |
| 项目编辑器 · 故事板（V1.9.3 #340） | `POST /api/projects/{id}/chapters/{index}/retry` | `zhiying_chapter_retry` | `id` `index` `timeoutMs` | 否 |
| 项目编辑器 · 来源资料（#474 重新导入） | `GET /api/projects/{id}/source/replace` | `zhiying_source_replace_impact` | `id` `timeoutMs` | 否 |
| 项目编辑器 · 来源资料（#474 重新导入） | `POST /api/projects/{id}/source/replace` | `zhiying_source_replace` | `id` `expectedUpdatedAt` `file` `text` `importMode` `invalidateStoryboard` `confirm` `timeoutMs` | **条件** |
| 项目编辑器 · 声音设置 | `GET /api/projects/{id}/voice/draft` | `zhiying_voice_draft_get` | `id` `timeoutMs` | 否 |
| 项目编辑器 · 声音设置 | `POST /api/projects/{id}/voice/draft` | `zhiying_voice_draft_upload` | `id` `audio` `timeoutMs` | 否 |
| 项目编辑器 · 声音设置 | `PATCH /api/projects/{id}/voice/draft` | `zhiying_voice_draft_update` | `id` `transcript` `speed` `timeoutMs` | 否 |
| 项目编辑器 · 声音设置 | `POST /api/projects/{id}/voice` | `zhiying_voice_profile_create` | `id` `voiceId` `transcript` `audio` `timeoutMs` | 否 |
| 项目编辑器 · 声音设置 | `POST /api/projects/{id}/voice/preview` | `zhiying_voice_preview` | `id` `text` `speed` `timeoutMs` | 否 |
| 项目编辑器 · 声音设置 | `POST /api/projects/{id}/voice/generate` | `zhiying_voice_generate` | `id` `speed` `sceneId` `force` `timeoutMs` | 否 |
| 项目编辑器 · 渲染导出 | `GET /api/projects/{id}/preflight` | `zhiying_preflight_check` | `id` `preset` `timeoutMs` | 否 |
| 项目编辑器 · 渲染导出 | `GET /api/projects/{id}/render-estimate` | `zhiying_render_estimate` | `id` `preset` `timeoutMs` | 否 |
| 项目编辑器 · 渲染导出 | `POST /api/projects/{id}/render` | `zhiying_render_start` | `id` `preset` `allowIssues` `confirmRisks` `timeoutMs` | 否 |
| 项目编辑器 · 渲染导出 | `GET /api/projects/{id}/export-flow` | `zhiying_export_flow` | `id` `preset` `timeoutMs` | 否 |
| 项目编辑器 · 质检交付 | `GET /api/projects/{id}/exports` | `zhiying_export_list` | `id` `validate` `timeoutMs` | 否 |
| 项目编辑器 · 质检交付 | `POST /api/projects/{id}/exports/{jobId}/validate` | `zhiying_export_validate` | `id` `jobId` `timeoutMs` | 否 |
| 项目编辑器 · 质检交付 | `GET /api/projects/{id}/qc` | `zhiying_qc_report` | `id` `refresh` `cached` `timeoutMs` | 否 |
| 项目编辑器 · 质检交付 | `GET /api/projects/{id}/visual-qa`（URL，不拉流） | `zhiying_visual_qa_report` | `id` `jobId` `file` `timeoutMs` | 否 |
| 项目编辑器 · 成片精修 / 导出下载 | `GET /api/projects/{id}/output`（URL，不拉流） | `zhiying_output_url` | `id` `jobId` `inline` `timeoutMs` | 否 |
| 项目编辑器 · 成片精修 | `GET /api/projects/{id}/subtitles`（URL，不拉流） | `zhiying_subtitles_export` | `id` `format` `timeoutMs` | 否 |
| 项目编辑器 · 成片精修 | `POST /api/projects/{id}/delivery` | `zhiying_delivery_create` | `id` `jobId` `timeoutMs` | 否 |
| 项目编辑器 · 成片精修 | `GET /api/projects/{id}/delivery/{jobId}`（JSON + URL） | `zhiying_delivery_get` | `id` `jobId` `probe` `timeoutMs` | 否 |
| 项目编辑器 · 备份 | `GET /api/projects/{id}/backups` | `zhiying_backup_list` | `id` `timeoutMs` | 否 |
| 项目编辑器 · 备份 | `GET /api/projects/{id}/backups?download=`（URL，不拉流） | `zhiying_backup_download_url` | `id` `snapshotId` `timeoutMs` | 否 |
| 项目编辑器 · 备份 | `GET /api/projects/{id}/backups?verify=` | `zhiying_backup_verify` | `id` `snapshotId` `timeoutMs` | 否 |
| 项目编辑器 · 备份 | `POST /api/projects/{id}/backups` | `zhiying_backup_create` | `id` `timeoutMs` | 否 |
| 项目编辑器 · 备份 | `POST /api/projects/{id}/backups (action=restore)` | `zhiying_backup_restore` | `id` `snapshotId` `confirm` `timeoutMs` | **是** |
| 项目编辑器 · 备份 | `POST /api/projects/{id}/backups (action=duplicate)` | `zhiying_backup_duplicate` | `id` `timeoutMs` | 否 |
| 项目编辑器 · 备份 | `POST /api/projects/{id}/backups (action=lock)` | `zhiying_backup_lock` | `id` `snapshotId` `locked` `timeoutMs` | 否 |
| 首页 dashboard · 恢复项目 | `POST /api/backups/restore` | `zhiying_backup_import` | `file` `timeoutMs` | 否 |
| 项目编辑器 · 素材 | `POST /api/projects/{id}/assets` | `zhiying_asset_upload` | `id` `file` `kind` `replace` `scenes` `timeoutMs` | 否 |
| 项目编辑器 · 图片搜索 | `POST /api/projects/{id}/assets/commons` | `zhiying_asset_from_commons` | `id` `title` `attribution` `confirmed` `timeoutMs` | 否 |
| 项目编辑器 · 品牌栏 | `POST /api/projects/{id}/brand-kit` | `zhiying_brand_apply` | `id` `brandKitId` `timeoutMs` | 否 |
| 项目编辑器 · 品牌栏 | `DELETE /api/projects/{id}/brand-kit` | `zhiying_brand_remove` | `id` `timeoutMs` | 否 |
| 任务中心 | `GET /api/tasks` | `zhiying_task_list` | `status` `kind` `projectId` `limit` `timeoutMs` | 否 |
| 任务中心 | `GET /api/jobs/{id}` | `zhiying_job_get` | `id` `timeoutMs` | 否 |
| 任务中心 · 检查中断任务 | `POST /api/tasks/recover` | `zhiying_task_recover` | `timeoutMs` | 否 |
| 任务中心 · 任务日志 | `GET /api/jobs/{id}/logs` | `zhiying_job_logs` | `id` `tail` `timeoutMs` | 否 |
| 任务中心 · 取消渲染 | `POST /api/jobs/{id}/cancel` | `zhiying_job_cancel` | `id` `timeoutMs` | 否 |
| 任务中心 · 重试渲染 | `POST /api/jobs/{id}` | `zhiying_job_retry` | `id` `mode` `allowIssues` `confirmRisks` `confirm` `timeoutMs` | **条件** |
| 任务中心 · 暂停（V1.9.3 #339） | `POST /api/jobs/{id}/pause` | `zhiying_job_pause` | `id` `timeoutMs` | 否 |
| 任务中心 · 恢复（V1.9.3 #339） | `POST /api/jobs/{id}/resume` | `zhiying_job_resume` | `id` `timeoutMs` | 否 |
| 设置页 · 品牌套件 | `GET /api/settings/brand-kits` | `zhiying_brandkit_list` | `timeoutMs` | 否 |
| 设置页 · 品牌套件 | `POST /api/settings/brand-kits` | `zhiying_brandkit_create` | `brandKit` `timeoutMs` | 否 |
| 设置页 · 品牌套件 | `PATCH /api/settings/brand-kits` | `zhiying_brandkit_update` | `id` `action` `name` `patch` `timeoutMs` | 否 |
| 设置页 · 品牌套件 | `DELETE /api/settings/brand-kits?id=` | `zhiying_brandkit_delete` | `id` `confirm` `timeoutMs` | **是** |
| 设置页 · 品牌套件 | `POST /api/settings/brand-kits/logo` | `zhiying_brandkit_logo_upload` | `logo` `timeoutMs` | 否 |
| 设置页 · 导出预设 | `GET /api/settings/export-presets` | `zhiying_exportpreset_list` | `timeoutMs` | 否 |
| 设置页 · 导出预设 | `POST /api/settings/export-presets` | `zhiying_exportpreset_create` | `id` `preset` `timeoutMs` | 否 |
| 设置页 · 导出预设 | `PATCH /api/settings/export-presets` | `zhiying_exportpreset_update` | `id` `action` `name` `preset` `timeoutMs` | 否 |
| 设置页 · 导出预设 | `DELETE /api/settings/export-presets?id=` | `zhiying_exportpreset_delete` | `id` `confirm` `timeoutMs` | **是** |
| 设置页 · 制作模板 | `GET /api/settings/production-templates` | `zhiying_productiontemplate_list` | `timeoutMs` | 否 |
| 设置页 · 制作模板 | `POST /api/settings/production-templates` | `zhiying_productiontemplate_create` | `id` `template` `timeoutMs` | 否 |
| 设置页 · 制作模板 | `PATCH /api/settings/production-templates` | `zhiying_productiontemplate_update` | `id` `action` `name` `timeoutMs` | 否 |
| 设置页 · 制作模板 | `DELETE /api/settings/production-templates?id=` | `zhiying_productiontemplate_delete` | `id` `confirm` `timeoutMs` | **是** |
| 设置页 · 制作模板 | `GET /api/settings/production-templates?id=` | `zhiying_productiontemplate_get` | `id` `timeoutMs` | 否 |
| 设置页 · 制作模板 | `POST /api/projects/{id}/production-template/extract` | `zhiying_productiontemplate_extract` | `id` `name` `renderPreset` `timeoutMs` | 否 |
| 设置页 · 制作模板 | `GET /api/settings/production-templates/export` | `zhiying_productiontemplate_export` | `id` `timeoutMs` | 否 |
| 设置页 · 制作模板 | `POST /api/settings/production-templates/import` | `zhiying_productiontemplate_import` | `envelope` `templates` `timeoutMs` | 否 |
| 设置页 · 语音克隆（在线方案） | `GET /api/settings/mimo-tts` | `zhiying_mimo_settings_get` | `timeoutMs` | 否 |
| 设置页 · 语音克隆（在线方案） | `PUT /api/settings/mimo-tts` | `zhiying_mimo_settings_update` | `defaultProvider` `baseUrl` `apiKey` `timeoutMs` | **是** |
| 设置页 · 语音克隆（在线方案） | `POST /api/settings/mimo-tts/test` | `zhiying_mimo_connection_test` | `timeoutMs` | **是** |
| 首页 dashboard · 体验项目（#470） | `GET /api/demo` | `zhiying_demo_status` | `timeoutMs` | 否 |
| 首页 dashboard · 体验项目（#470） | `POST /api/demo/open` | `zhiying_demo_open` | `timeoutMs` | 否 |
| 项目编辑器 · 人工审核（#342） | `GET /api/projects/{id}/review` | `zhiying_review_state` | `id` `timeoutMs` | 否 |
| 项目编辑器 · 人工审核（#342） | `POST /api/projects/{id}/review` | `zhiying_review_decide` | `id` `action` `note` `timeoutMs` | 否 |
| 项目编辑器 · 人工审核（#342） | `GET /api/projects/{id}/review/config` | `zhiying_review_config_get` | `id` `timeoutMs` | 否 |
| 项目编辑器 · 人工审核（#342） | `PUT /api/projects/{id}/review/config` | `zhiying_review_config_set` | `id` `nodes` `timeoutMs` | 否 |
| 任务中心 · 批量渲染（#343） | `POST /api/batches` | `zhiying_batch_submit` | `items` `name` `priority` `concurrency` `templateId` `allowIssues` `confirmRisks` `timeoutMs` | 否 |
| 任务中心 · 批量渲染（#343） | `GET /api/batches/{id}` | `zhiying_batch_status` | `id` `timeoutMs` | 否 |
| 任务中心 · 批量渲染（#343） | `POST /api/batches/{id}/cancel` | `zhiying_batch_cancel` | `id` `timeoutMs` | 否 |
| 任务中心 · 批量渲染（#343） | `POST /api/batches/{id}/retry` | `zhiying_batch_retry` | `id` `timeoutMs` | 否 |
| 设置页 · 读音规则 | `GET /api/settings/pronunciation` | `zhiying_pronunciation_get` | `timeoutMs` | 否 |
| 设置页 · 读音规则 | `PUT /api/settings/pronunciation` | `zhiying_pronunciation_update` | `rules` `timeoutMs` | 否 |
| 设置页 · 通用声音 | `GET /api/settings/voice` | `zhiying_voice_setting_get` | `timeoutMs` | 否 |
| 设置页 · 通用声音 | `POST /api/settings/voice` | `zhiying_voice_setting_update` | `transcript` `audio` `timeoutMs` | 否 |
| 编辑器工具 · 可复用场景模板 | `GET /api/templates` | `zhiying_scene_template_list` | `timeoutMs` | 否 |
| 编辑器工具 · 可复用场景模板 | `POST /api/templates` | `zhiying_scene_template_create` | `name` `scene` `timeoutMs` | 否 |
| 环境自检页 | `GET /api/environment` | `zhiying_environment_check` | `timeoutMs` | 否 |
| 环境自检页 · 模型 | `GET /api/models` | `zhiying_models_list` | `timeoutMs` | 否 |
| 系统健康（V1.9.3 #346） | `GET /api/health` | `zhiying_health_check` | `timeoutMs` | 否 |
| 编辑器工具 · 图片搜索 | `GET /api/commons/search` | `zhiying_commons_search` | `q` `timeoutMs` | 否 |
| 首页 dashboard · 能力探测 | `GET /api/capabilities` | `zhiying_system_capabilities` | `timeoutMs` | 否 |
| 一键全自动 · 计划 | `POST /api/projects（仅生成计划，不发请求）` | `zhiying_auto_plan` | `topic` `sourceText` `name` `aspectRatio` `styleId` `language` `durationSeconds` `allowIssues` `timeoutMs` | 否 |
| 一键全自动 · 执行 | `POST /api/projects` | `zhiying_auto_start` | `topic` `sourceText` `name` `aspectRatio` `styleId` `language` `durationSeconds` `allowIssues` `timeoutMs` | 否 |
| 一键全自动 · 状态 | `GET /api/projects/{id}` | `zhiying_auto_status` | `projectId` `topic` `sourceText` `name` `aspectRatio` `styleId` `language` `durationSeconds` `allowIssues` `timeoutMs` | 否 |
| DryRun 计划预览（#370） | `POST /api/plan/dryrun` | `zhiying_dryrun_plan` | `workflow` `inputs` `projectId` `timeoutMs` | 否 |
| DryRun 计划执行（#370） | `POST /api/plan/dryrun/execute` | `zhiying_dryrun_execute` | `plan` `confirm` `timeoutMs` | **是** |
| 参数推荐（#341） | `POST /api/projects/{id}/param/recommend` | `zhiying_param_recommend` | `projectId` `contentType` `stage` `estimatedTokenIn` `estimatedTokenOut` `constraints` `overrides` `timeoutMs` | 否 |
| 参数推荐（#341） | `POST /api/projects/{id}/param/validate` | `zhiying_param_validate` | `projectId` `model` `providerId` `params` `contentType` `estimatedTokenIn` `estimatedTokenOut` `timeoutMs` | 否 |
| 项目编辑器 · 资源成本（#347） | `GET /api/projects/{id}/costs/summary` | `zhiying_cost_summary` | `id` `timeoutMs` | 否 |
| 项目编辑器 · 资源成本（#347） | `GET /api/projects/{id}/costs/calls` | `zhiying_cost_calls` | `id` `page` `pageSize` `stage` `taskId` `timeoutMs` | 否 |
| 项目编辑器 · 资源成本（#347） | `PUT /api/projects/{id}/budget` | `zhiying_budget_set` | `id` `limitUsd` `currency` `strategy` `confirm` `timeoutMs` | **是** |
| 项目编辑器 · 资源成本（#347） | `POST /api/projects/{id}/budget/confirm` | `zhiying_budget_confirm` | `id` `note` `confirm` `timeoutMs` | **是** |
| 质量基准库（#372） | `GET /api/bench/datasets` | `zhiying_bench_datasets` | `timeoutMs` | 否 |
| 质量基准库（#372） | `GET /api/bench/datasets/{id}` | `zhiying_bench_dataset_get` | `datasetVersion` `timeoutMs` | 否 |
| 质量基准库（#372） | `GET /api/bench/runs/{id}` | `zhiying_bench_run_status` | `runId` `timeoutMs` | 否 |
| 质量基准库（#372） | `POST /api/bench/runs` | `zhiying_bench_run` | `model` `runId` `datasetVersion` `promptId` `promptVersion` `promptTemplate` `configType` `label` `cacheState` `gateVersion` `repeats` `params` `baseUrl` `timeoutMs` | 否 |
| 质量基准库（#372） | `POST /api/bench/runs/{id}/cancel` | `zhiying_bench_cancel` | `runId` `timeoutMs` | 否 |
| 质量基准库（#372） | `POST /api/bench/runs/{id}/resume` | `zhiying_bench_resume` | `runId` `baseUrl` `timeoutMs` | 否 |
| 质量基准库（#372） | `GET /api/bench/runs/{id}/report` | `zhiying_bench_report` | `runId` `format` `timeoutMs` | 否 |
| 质量基准库（#372） | `POST /api/bench/compare` | `zhiying_bench_compare` | `baselineRunId` `candidateRunIds` `compareId` `timeoutMs` | 否 |
| 质量基准库（#372） | `POST /api/bench/ratings` | `zhiying_bench_rate` | `runId` `sampleId` `ratingId` `evaluatorKind` `evaluatorId` `evaluatorVersion` `promptHash` `scores` `note` `timeoutMs` | 否 |
| 质量基准库（#372） | `GET /api/bench/gates` | `zhiying_bench_gates_get` | `version` `timeoutMs` | 否 |
| 质量基准库（#372） | `PUT /api/bench/gates` | `zhiying_bench_gates` | `version` `thresholds` `timeoutMs` | 否 |
| 项目编辑器 · 生成记录（#373） | `GET /api/projects/{id}/manifests/{mid}` | `zhiying_manifest_get` | `id` `manifestId` `page` `pageSize` `timeoutMs` | 否 |
| 项目编辑器 · 生成记录（#373） | `GET /api/projects/{id}/manifests/{mid}/export` | `zhiying_manifest_export` | `id` `manifestId` `timeoutMs` | 否 |
| 项目编辑器 · 生成记录（#373） | `POST /api/projects/{id}/manifests/{mid}/rerun` | `zhiying_manifest_rerun` | `id` `manifestId` `dryRun` `timeoutMs` | 否 |
| 质量审核（#345） | `GET /api/projects/{id}/quality/audit` | `zhiying_quality_audit` | `projectId` `phase` `timeoutMs` | 否 |
| 质量审核（#345） | `POST /api/projects/{id}/quality/fix` | `zhiying_quality_fix` | `projectId` `findingKeys` `maxRetries` `phase` `confirm` `timeoutMs` | **是** |

> 敏感列含义：**是** = 破坏性操作，需两步确认（先取 `confirmationToken` 再回传，见 §4）；**条件** = 仅在特定参数下需要确认（见工具描述）；否 = 普通操作。
> 路由列标注 **URL，不拉流** 的工具只返回下载地址、不请求资源体；**JSON + URL** 表示先走 JSON 探测（保留 404/409/过期语义）再附上下载地址。
> 上表由 `pnpm --filter @m2v/mcp tools:md` 从 `src/registry.ts` 生成，请勿手工编辑表格内容。
<!-- END GENERATED TABLE -->

## 8. 一键全自动视频生成（#338）

三个工具组成一条链，**不新建任何后端能力**——每一步都调用页面同款 REST 接口：

| 工具 | 作用 | 副作用 |
| --- | --- | --- |
| `zhiying_auto_plan` | 按创作约束生成执行计划 | **无**（纯校验，零请求） |
| `zhiying_auto_start` | 建项目并启动全链，返回 `planId` / `projectId` / 当前阶段 | 建项目（非破坏性） |
| `zhiying_auto_status` | 查询进度并顺带推进一步（幂等），直到给出成品路径 | 按需推进 |

### 约束的强制与否（如实标注；谎报生效即为缺陷）

| 约束 | 是否强制 | 说明 |
| --- | --- | --- |
| `aspectRatio` | ✅ 强制 | 传入 `POST /api/projects`，非法值直接报错 |
| `styleId` | ✅ 强制 | 同上，仅接受 `minimal-tech` / `clean-light` / `academic` / `social-short` / `whiteboard` |
| `sourceText` / `topic` | ✅ 强制 | 二选一；只有主题时套**固定文本模板**补足 30 字（**不做模型调用**），真正写作仍由既有「资料→分析→分镜」链路完成 |
| `language` | ⚠️ 仅记录 | 现有服务无内容语言字段，旁白语言跟随资料正文语言；想要某语言就提供该语言的 `sourceText` |
| `durationSeconds` | ⚠️ 仅记录 | 现有服务无项目级目标时长字段；实际时长 = 各场景 `duration` 之和 |
| `allowIssues` | ✅ 强制（可选） | 默认 `false`：导出前检查有阻断项就如实报错；显式传 `true` 才等价于页面上「确认风险并继续」 |

计划里每条约束都带 `enforced` + `handling` +（未强制时的）`reason`，客户端可直接展示给用户。

### 执行语义

- **步骤**：资料（含复核闸）→ 分镜 → 语音 → 渲染 → 导出，与页面顺序一致。
- **复核闸**：新项目必然经过 `awaiting_source_review`，本链路用 `POST /api/projects/{id}/source` 自动过闸——与页面「使用此正文生成分镜」**同一个接口、同一份正文**。
- **推进**：`zhiying_auto_status` 每次最多做一件事；服务端进程内另有 15s 后台驱动（`.unref()`，不阻塞退出），客户端不轮询也会继续。
- **幂等**：只有状态明确「需要动手」时才发请求；任务运行中、失败、已完成一律只读，重复轮询或双客户端不会重复提交。
- **失败**：任一步失败即停，原样透出上游 `error` / `serverCode`，**绝不把失败报成成功**；重试请显式调用既有重试工具（`zhiying_project_retry` 等）。
- **超时**：语音步是 40–90s 的同步接口，走 600s 长超时（`LONG_TIMEOUT_MS`），不会被 30s 默认值掐断。

### 典型调用

```jsonc
// 1) 起链（也可以先用 zhiying_auto_plan 预演）
{ "name": "zhiying_auto_start", "arguments": { "topic": "量子计算入门", "aspectRatio": "16:9", "styleId": "academic" } }
// → { ok: true, data: { projectId, planId, plan, state } }

// 2) 轮询到拿到成品
{ "name": "zhiying_auto_status", "arguments": { "projectId": "cmx…" } }
// → phase: running → completed 时带 output.path 与 output.url
```

