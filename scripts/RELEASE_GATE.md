# 发布门禁使用说明（#423）

版本化发布测试矩阵 + 自动执行器 + 门禁报告。任何一次发布构建都应先跑通本门禁，报告通过才允许发布。

## 文件

| 文件 | 说明 |
| --- | --- |
| `scripts/release-gate.mjs` | 执行器（Node，无新依赖） |
| `scripts/release-gate.matrix.json` | 版本化测试矩阵（分支/产物哈希/全部检查项），随版本提交 |
| `data/release-gate/<时间戳>/report.{json,md}` | 每次运行的门禁报告（数据目录，不入库） |
| `data/release-gate/evidence/<id>.json` | 真实设备/人工项的证据文件（QA 执行后放入） |

## 快速用法

```powershell
node scripts/release-gate.mjs                 # 全矩阵（发布前必须全绿）
node scripts/release-gate.mjs --list          # 列出矩阵项
node scripts/release-gate.mjs --only a,b      # 只跑指定项（报告标记 partial）
node scripts/release-gate.mjs --fail-fast     # 首个阻断失败即停（迭代修复时用）
node scripts/release-gate.mjs --strict-clean  # 工作区不干净即阻断（发布时用）
node scripts/release-gate.mjs --freeze-hashes # 把当前产物 SHA-256 冻结回矩阵
```

退出码：`0` = PASS；`1` = 阻断（任一 blocking 项未 PASS）；`2` = 用法/矩阵错误。
**禁止**用改矩阵降级 blocking 的方式绕过门禁；跳过必须 `kind: "skip"` 并写 reason，报告如实展示。

## 项类型

| type/kind | 行为 | 判定 |
| --- | --- | --- |
| `git` | 绑定 `binding.requireBranch`，记录 commit/脏文件 | 分支不符 → FAIL；脏文件仅记录，`--strict-clean` 才阻断 |
| `sha256` | 产物存在性 + SHA-256（文件或目录聚合）+ `release-info.version == binding.expectVersion` + `setup.sha256` 与安装包一致 | 缺失/哈希不匹配/版本过期 → FAIL（须重建安装包） |
| `http` | GET 端点，断言 `expectPath` === `expectValue` | 不满足 → FAIL |
| `command` | shell 命令（可 `cwd`/`timeoutSeconds`） | 非 0 或超时 → FAIL，报告附输出尾部 |

> Windows 提示：`command` 走 cmd.exe，**可执行文件路径必须用反斜杠**（`.venv\Scripts\python.exe`，正斜杠会报「不是内部或外部命令」）；`*` 通配符不要加引号以外的转义，交由被调程序自己展开。
| `real-device` / `manual` | 读证据文件，不自动执行 | 证据缺失/不合规 → **未测（阻断）**；`status: fail` → FAIL |
| `skip` | 显式跳过 | 必须带 `reason`，计入报告 SKIP |

## 证据文件格式（QA 填写）

路径必须与矩阵 `evidence` 字段一致，例如 `data/release-gate/evidence/e2e-clean-install.json`：

```json
{
  "id": "e2e-clean-install",
  "status": "pass",
  "operator": "Karenwell",
  "recordedAt": "2026-12-03T10:00:00+08:00",
  "environment": "Windows 11 23H2 干净 VM · 安装包 Zhiying-Setup.exe sha256=68cf…",
  "details": "预期/实际结果、样本、日志与产物路径（如 data/release-gate/evidence/files/…）",
  "artifacts": ["data/release-gate/evidence/files/install-log.txt"]
}
```

必填字段 `id/status/operator/recordedAt/environment/details`，缺一即判「未测」。`status` 只允许 `pass|fail`。

## 发布流程

1. 切发布分支，确认构建：`pnpm build:desktop && pnpm build:installer`（产物过期会被 `artifact-sha256` 阻断）。
2. `node scripts/release-gate.mjs --freeze-hashes` 冻结产物哈希（此后任何产物改动都会阻断）。
3. 全矩阵执行：`node scripts/release-gate.mjs --strict-clean`。
4. 真实设备/人工项由 QA 按矩阵执行、落证据文件后重跑；任一 blocking 未 PASS 即阻断，看 `report.md` 的「阻断项」。
5. 失败修复复测：`node scripts/release-gate.mjs --only <阻断id>`，补证据后**全矩阵重跑**通过才算过。
6. 报告 `report.md`/`report.json` 随发布归档（含分支、提交、产物哈希、环境、逐项结果）。

## 扩展位（#424 供应链）

SBOM / SHA-256 校验项直接往矩阵 `items` 追加（`type: "command"` 或新增 `type`），报告框架无需改动；篡改或来源未知的产物应落在 `artifact-sha256` 或新增校验项上产生 FAIL 阻断。
