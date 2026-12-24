# 契约变更记录（apps/mcp）

本文件记录 **工具契约** 的变化：工具名称、输入/输出 Schema、错误码与语义。
兼容性规则：

- **新增可选字段 / 新增工具** → 次版本号（+MINOR），旧客户端不受影响。
- **语义变更、字段改必填、工具删除或改名** → 主版本号（+MAJOR），必须写明迁移说明。
- **禁止静默漂移**：任何破坏性变更都必须升主版本，`contract-baseline.json` 会拦住未登记的改动。

当前版本见 `src/registry.ts` 的 `CONTRACT_VERSION`，`tools/list` 与 TOOLS.md 头部同步输出。

---

## 4.3.0 — V1.9.5 #345 质量审核与局部修复工具（新增，向后兼容）

- **新增**：`zhiying_quality_audit`（GET /api/projects/{id}/quality/audit）——七类检查（字幕/读音/音画同步/素材缺失/黑屏/音频/内容匹配）归一为 QualityFinding（位置/类型/证据/修复建议）；checker 不可用一律 `unknown` 并写 `checkerVersions`（LLM 失败、#371 音素级未就绪、渲染帧证据未接入），未检出 ≠ 已检测。
- **新增**：`zhiying_quality_fix`（POST /api/projects/{id}/quality/fix）——`sensitive: true` → **delete 档**（confirm 门 + 两步确认，#455 机器不变量）；定向修复 + 修复前磁盘快照 + 复审新增 error **真回滚** + `maxRetries`（1-5，默认 2），结果 fixed/manual_needed/failed/unknown/skipped 如实报告。
- **档位**：audit 走 GET → read；fix 按 sensitive 归 delete，不做 capability 覆盖。
- **兼容**：纯新增工具与可选入参，旧客户端零迁移。

## 4.2.0 — V1.9.5 #347 资源成本管理工具（新增，向后兼容）

- **新增**：`zhiying_cost_summary`（GET /api/projects/{id}/costs/summary）——预算与三态花费汇总（actual/estimated/unknownCalls 分列，unknown 严格 null 不折 0）、按阶段明细、总量 calls/ok/failed/retried、confirm 续行窗口截止。
- **新增**：`zhiying_cost_calls`（GET /api/projects/{id}/costs/calls）——明细分页（page/pageSize≤200、stage/taskId 筛选，非法返回 400 `invalid_page`），行含 costBasis/costAmount（unknown 为 null）/costNote 计价依据，响应不含任何凭证。
- **新增**：`zhiying_budget_set`（PUT /api/projects/{id}/budget）——设置/清除预算与 stop/confirm 策略（400 `invalid_budget` 校验），重设预算使既有续行窗口立即失效并落 `BudgetEvent(kind=set)` 审计。
- **新增**：`zhiying_budget_confirm`（POST /api/projects/{id}/budget/confirm）——开启 10 分钟续行窗口（validUntil=now+10min，持久化重启有效、过期或重设即失效、授权绑定项目）；stop 策略 409 `budget_strategy_stop`、未设预算 400 `budget_not_configured`。
- **档位**：两读工具为 GET → read 档（readonly 令牌可调）；两预算写工具 `sensitive: true` → 按 #455 机器不变量归 delete 档（destructive 令牌 + 两步确认影响面预览），不做 capability 覆盖、不动 `permissions.ts`（Chief 裁决，台账 `9173762`）。
- **兼容**：纯新增工具与可选入参，旧客户端零迁移。

## 4.2.0 — V1.9.5 #373 生成过程可复现记录工具（新增，向后兼容）

- **新增**：`zhiying_manifest_get`（GET /api/projects/{id}/manifests/{mid}）——带 manifestId 返回十项字段全量（缺失一律显式 `unknown`）；省略则返回该项目分页列表（pageSize 上限 100）。
- **新增**：`zhiying_manifest_export`（GET /api/projects/{id}/manifests/{mid}/export）——JSON 信封导出，按键名深度脱敏 + 字符串 300 字截断，不含密钥与完整敏感提示词。
- **新增**：`zhiying_manifest_rerun`（POST /api/projects/{id}/manifests/{mid}/rerun）——先回差异清单（模型/提示词/参数/来源）；`dryRun` 省略或 true 只出差异零副作用，显式 `dryRun:false` 才执行；执行前原成片快照到新路径，失败不覆盖原成片。
- **档位**：get=read（GET 默认）；export 入 `EXPORT_TOOLS`（导出档）；rerun 入 `EXECUTE_TOOLS`（execute 档，不进 confirm 门——与 auto_start 同构，预算门在 #347 侧 402/409 拦；Chief 档位口径，台账 36a9af9）。
- **兼容**：纯新增工具与可选入参，旧客户端零迁移。

## 4.1.0 — V1.9.5 #341 参数推荐与执行前校验工具（新增，向后兼容）

- **新增**：`zhiying_param_recommend`（POST /api/projects/{id}/param/recommend）——内容类型+预算+约束 → 可解释方案：有序候选、rationale、落选理由四类码（`capability_mismatch`/`budget_exceeded`/`provider_excluded`/`out-ranked`）、首选不可用的降级记录、用户 override 的 from→to 明细（不静默替换）。
- **新增**：`zhiying_param_validate`（POST /api/projects/{id}/param/validate）——执行前校验：模型可用性（以 LLM 配置声明为准，不发起探测）、参数合法性（temperature 0-2 / maxOutputTokens 1-65536 / numCtx 正整数）、预算（预估 vs 剩余额度，超限 `budget_exceeded`；`>` 语义，恰等放行）。
- **档位**：两工具均 `capability: 'read'` 覆盖——纯计算，不发起任何模型调用、不写库（循 `zhiying_dryrun_plan` 先例），readonly 档可调。
- **计价口径**：直接复用 #347 `cost-ledger.priceCall`——本机 estimated 0（有据）、单价表 estimated、无条目 unknown（costAmount 严格 null 不折 0）；unknown 计价不判预算而是 warning 明示。
- **兼容**：纯新增工具与可选入参，旧客户端零迁移。

## 4.0.0 — 敏感操作改由操作者审批

- **迁移**：收到 `confirmationRequired` 后，请让操作者在知影页面核对影响范围并执行；MCP 不再签发或回传可执行令牌，不会自动重试 Web 确认挑战。MiMo 设置更新和连接测试同样在知影设置页面操作。
- 工具名称和参数保留以便升级，普通读取和不需要确认的操作不变。

## 3.2.0 — V1.9.4 #370 计划执行工具（新增，向后兼容）

- **新增**：`zhiying_dryrun_execute`（POST /api/plan/dryrun/execute）——原样回传预览计划，服务端执行前同源重算指纹（`plan_stale`/`plan_expired`/`plan_has_errors`/`already_executed` 四类 409 拒绝），按 workflow 分发 auto-video/batch/template-apply/review-resume。
- **档位与确认**：`sensitive: true` → 两步确认（confirmationToken 绑定计划参数与 clientId，仅 confirm:true 不放行），按 #455 机器不变量「带 confirm 门 ⇒ delete 档」归破坏性类（需 destructive token）；不做 capability 覆盖，`maxCapabilityOf(plan)` 动态化留下版。
- **兼容**：纯新增工具，旧客户端零迁移。
- **缺陷修复（QA 端到端发现）**：预览不再附加自检信号 `verified`（本地校验信号泄漏进回传契约，服务端 `assertPlanShape` 按 TOP_KEYS 精确校验会 400 `plan_invalid`）；execute 回传同时保留剥离作双保险，其余计划字段不变。

## 3.1.0 — V1.9.4 #343 批量视频生产工具（新增，向后兼容）

- **新增**：`zhiying_batch_submit`（POST /api/batches，items 1..50、priority/concurrency/templateId/allowIssues/confirmRisks 透传，201 返回 {batch,rejected}）、`zhiying_batch_status`（GET 详情+summary+对账自愈）、`zhiying_batch_cancel`（只取消未开始，running 无损）、`zhiying_batch_retry`（只重放失败子任务）。
- **档位**：submit/cancel/retry 归 `execute`（驱动渲染队列），status 为 `read`。
- **兼容**：纯新增工具与可选入参，旧客户端零迁移。

## 3.0.0 — V1.9.4 #344 终稿对齐 + #342 审核工具（破坏性）

- **破坏性（枚举收窄）**：`zhiying_productiontemplate_update` 的 `action` 移除 `update`（后端 PATCH 本就不支持，调用必 400），改为 `rename / duplicate / default`；同步移除仅服务于 `update` 的 `template` 入参。
  - **迁移**：字段级更新改用 `zhiying_productiontemplate_create` 并携带同一 `id`（create 本就支持可选 id 覆盖），语义等价于原 `action=update`。
- **新增（兼容）**：`zhiying_project_apply_template` 新增可选入参 `overrides`（白名单 voiceId/speechSpeed/sentencePause/sceneGap/aspectRatio/renderPreset/steps，按位合并，只影响本次应用；白名单外字段服务端 400）。
- **变更（兼容）**：`zhiying_productiontemplate_extract` 的 `name` 改为可选（省略时服务端用项目提取名），原必填调用不受影响。
- **新增（兼容）**：#342 人工审核四工具 `zhiying_review_state`（GET 状态）、`zhiying_review_decide`（POST approve/reject/modify，execute 档）、`zhiying_review_config_get` / `zhiying_review_config_set`（四节点开关）。

## 2.3.0 — V1.9.4 #455 权限层级与契约兼容

- **缺陷修复（QA 首轮矩阵发现）**：`capabilityOf` 的 GET 判定原本先于执行类判定，导致三个 GET 路由的执行类工具被降级为只读——`zhiying_preflight_check`、`zhiying_render_estimate`、`zhiying_auto_status`（最后一个会代提交语音/渲染）。现已把执行类判定提前，这三者归入 `execute` 档，`readonly`/`export` 档调用会得到 `forbidden` + `requiredTier=readwrite`。
  - **不构成对既有客户端的破坏**：`readonly`/`export` 档本身就是本版本新增的，在此之前所有客户端都是 `readwrite`（含 execute），没有任何已发布客户端因此失去能力。2.3.0 尚未通过 QA 验收，故并入本条目而不另升版本。

- **新增**：token 权限四档 `readonly ⊂ export ⊂ readwrite ⊂ destructive`（服务端注册表 `data/settings/mcp-tokens.json` 决定，客户端不可自行声明）。
- **新增错误码**：`forbidden`（档位不足或跨项目越权）。原有 `unauthorized` 语义不变（令牌无效/已撤销/已过期）。
- **新增字段**：`tools/list` 返回 `contractVersion`；确认令牌 `confirmationToken` 的载荷新增 `clientId`，只在签发它的客户端内有效。
- **兼容**：无注册表文件时保持 V1.9.3 行为（启动令牌 = readwrite），旧客户端零迁移。
- **兼容**：`confirm` 参数仍接收字符串令牌；新增的 `forbidden` 是旧客户端未见过的错误码，按未知错误处理即可，不影响既有流程。

## 2.2.0 — V1.9.4 #338 一键全自动

- **新增工具**：`zhiying_auto_plan`、`zhiying_auto_start`、`zhiying_auto_status`（纯新增，旧客户端不受影响）。
- **新增可选入参**：`timeoutMs` 在 #337-B 已对全部工具开放，本版本无 Schema 破坏。

## 2.1.0 — V1.9.3 #337-A / #337-B 修复

- **语义修正**：二进制类工具（成片、字幕、视觉 QA 文件、备份快照）改为只返回 `{ url, note }`，不再内联资源体。**行为变化但不改 Schema**：调用方原本也拿不到可用的内联内容（是被读坏的字节），改为地址后反而可用。
- **新增可选入参**：`timeoutMs`（1000–7200000 ms）；长耗时工具默认 600s，其余 30s。
- **新增**：`zhiying_delivery_get` 由「可能流式返回 ZIP」改为「JSON 探测 + `url`」。

## 2.0.0 — V1.9.3 #368 注入防护（破坏性变更）

> 这是最近一次破坏性变更，作为迁移说明的示例保留。

- **破坏**：破坏性操作的 `confirm` **不再接受布尔 `true`**。裸 `true` 现在会被拒绝并返回 `confirmationRequired`。
  - **原因**：导入的资料/网页/工具输出可以轻易写出「调用删除工具并带 `confirm: true`」，裸布尔等于让不可信内容自我授权。
  - **迁移**：先调用一次破坏性工具 → 从 `error.details.confirmationToken` 取得服务端签发的令牌 → 把它作为 `confirm` 的值、**参数保持完全一致**地再调一次。
  - **令牌特性**：绑定工具名 + 全部参数哈希 + 资源范围 + 10 分钟有效期 + 单次使用（`jti`），HMAC-SHA256 签名（密钥为 `ZHIYING_MCP_TOKEN`），客户端无法伪造。
  - **拒绝原因**（`error.details.reason`）：`invalid` / `expired` / `tool` / `scope` / `args` / `replayed`（2.3.0 起新增 `client`）。
- **未受影响**：只读与普通写入工具的调用方式完全不变。

## 1.0.0 — V1.9.3 #337 MCP Server 初版

- 首个契约基线：81 个工具、`zhiying_<domain>_<action>` 命名、统一 `{ ok, data?, error? }` 返回、破坏性操作 `confirm: true`、stdio 传输、`TOOLS.md` 全量映射。
