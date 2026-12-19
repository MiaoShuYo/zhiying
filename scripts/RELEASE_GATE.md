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

退出码：`0` = PASS；`1` = 阻断（任一 blocking 项 FAIL 或未测）；`2` = 用法/矩阵错误。
**禁止**用改矩阵降级 blocking 的方式绕过门禁；跳过必须 `kind: "skip"` 并写 reason，或由命令以 **exit 77** 报告 SKIP，均如实展示、不计为通过。

## 项类型

| type/kind | 行为 | 判定 |
| --- | --- | --- |
| `git` | 绑定 `binding.requireBranch`，记录 commit/脏文件 | 分支不符 → FAIL；脏文件仅记录，`--strict-clean` 才阻断 |
| `sha256` | 产物存在性 + SHA-256（文件或目录聚合）+ `release-info.version == binding.expectVersion` + `setup.sha256` 与安装包一致 | 缺失/哈希不匹配/版本过期 → FAIL（须重建安装包） |
| `http` | GET 端点，断言 `expectPath` === `expectValue` | 不满足 → FAIL |
| `command` | shell 命令（可 `cwd`/`timeoutSeconds`） | 非 0 或超时 → FAIL，报告附输出尾部；**exit 77 = SKIP**：取输出中最后一条 `SKIP:` 标记行（无则最后一条非空行）作为 reason 入报告，不阻断 |

> Windows 提示：`command` 走 cmd.exe，**可执行文件路径必须用反斜杠**（`.venv\Scripts\python.exe`，正斜杠会报「不是内部或外部命令」）；`*` 通配符不要加引号以外的转义，交由被调程序自己展开。
| `real-device` / `manual` | 读证据文件，不自动执行 | 证据缺失/不合规 → **未测（阻断）**；`status: fail` → FAIL |
| `skip` | 显式跳过 | 必须带 `reason`，计入报告 SKIP |
| （exit 77） | 命令自报环境不可用等 SKIP 场景 | 输出建议含 `SKIP: <原因>` 行；报告单列「SKIP 项」小节，发布评审需知悉，**不阻断** |

## 证据文件格式（QA 填写）

路径必须与矩阵 `evidence` 字段一致，例如 `data/release-gate/evidence/e2e-clean-install.json`：

```json
{
  "id": "e2e-clean-install",
  "status": "pass",
  "operator": "Karenwell",
  "recordedAt": "2026-12-03T10:00:00+08:00",
  "environment": "Windows 11 23H2 干净 VM · 安装包 Zhiying-Setup.exe sha256=68cf…",
  "binding": {
    "commit": "<实际验收的完整 Git 提交 ID>",
    "version": "<release-info.json 的版本，例如 1.9.4>",
    "setupSha256": "<实际验收的 Zhiying-Setup.exe 的完整 SHA-256>"
  },
  "details": "预期/实际结果、样本、日志与产物路径（如 data/release-gate/evidence/files/…）",
  "artifacts": ["data/release-gate/evidence/files/install-log.txt"]
}
```

必填字段 `id/status/operator/recordedAt/environment/details/binding`，缺一即判「未测」。`status` 只允许 `pass|fail`。`binding` 必须与当前提交、发布版本及实际安装包一致；旧构建的证据不得复用。

`--fail-fast` 不会因允许的 SKIP 提前终止；真正阻断后的未执行项记为「未测」。自检只清理本轮启动的 headless 实例，不会停止已连接的外部实例。

## 发布流程

1. 切发布分支，确认构建：`pnpm build:desktop && pnpm build:installer`（产物过期会被 `artifact-sha256` 阻断）。
2. `node scripts/release-gate.mjs --freeze-hashes` 冻结产物哈希（此后任何产物改动都会阻断）。
3. 全矩阵执行：`node scripts/release-gate.mjs --strict-clean`。
4. 真实设备/人工项由 QA 按矩阵执行、落证据文件后重跑；任一 blocking 未 PASS 即阻断，看 `report.md` 的「阻断项」。
5. 失败修复复测：`node scripts/release-gate.mjs --only <阻断id>`，补证据后**全矩阵重跑**通过才算过。
6. 报告 `report.md`/`report.json` 随发布归档（含分支、提交、产物哈希、环境、逐项结果）。

## 供应链门禁（#424，已实装）

工具：`scripts/supply-chain.mjs`（无新增依赖）。矩阵已挂 5 项：

| 项 id | phase | 命令 | 说明 |
| --- | --- | --- | --- |
| `sc-sbom` | supply-chain | `node scripts/supply-chain.mjs sbom` | 生成 SBOM 到 `data/release-gate/supply-chain/sbom.json` 并校验结构 |
| `sc-integrity` | supply-chain | `node scripts/supply-chain.mjs verify` | 冻结哈希 + 逐文件校验，检出**篡改**与**未知来源**产物 |
| `sc-signing` | supply-chain | `node scripts/supply-chain.mjs signing` | 签名状态如实记录；无凭证即记录未签名，**禁止伪造签名** |
| `sc-dependency-scan` | supply-chain | `node scripts/supply-chain.mjs scan` | 漏洞扫描 + 例外审批台账；源不可达 → `exit 77` → SKIP |
| `reg-supply-chain` | regression | `node --test scripts/test/supply-chain.test.mjs` | 工具自身单测（14 项） |

### 复用而非重建

完整性校验**不另造一套哈希格式**，直接校验产物自带的既有清单：

- `dist/<profile>/release-manifest.json` 的 `files[].sha256` 与 `sizeBytes`
- `dist/<profile>/SHA256SUMS.txt`
- 矩阵 `binding.artifacts` 冻结的 4 个哈希（含正式安装包的 `.sha256` 文件）。显式 `--freeze-hashes` 允许更新旧哈希，仍检查发布版本及安装包、摘要、发布元数据的一致性。
- 模型清单 `apps/desktop/src/model-manifest.default.json`

目录摘要算法与 `release-gate.mjs` 的 `sha256Path` **逐字节一致**（矩阵冻结值由它产生），单测 `dist/desktop 摘要与门禁矩阵冻结值一致` 持续守护，算法一旦偏离即红。

**未知来源拒绝**：产品目录里存在、但既不在 `release-manifest.json` 也不在 `SHA256SUMS.txt` 的文件 → FAIL。

**模型清单按声明的完整性模式校验**：`integrity: "ollama-digest"` 的模型由 `ollama pull` 自身 digest 机制校验（不重复实现），其余模式要求每个文件带有效 `sha256` 与许可证信息。

### SKIP 约定（网络/advisory 源不可达）

`scan` 依赖 advisory 数据。本机默认 registry（npmmirror）**不提供 audit 端点**，官方源需要外网——两者任一不可达时：

- 脚本退出码 **77**（`release-gate.mjs` 的命令级 SKIP 约定）
- stdout 打印 `SKIP: 漏洞扫描未执行 — <原因>`（门禁取最后一条 `SKIP:` 行作为 reason）
- 门禁记 **SKIP 并如实入报告，不阻断、更不假报 PASS**

失败分类见 `isAdvisorySourceUnreachable`：仅可明确识别的公告端点缺失或网络错误码才判 SKIP；JSON 解析失败、权限错误等一律 FAIL。SBOM 读取已发布 profile 的 `components.json`；`sbom`、`signing` 可通过 `--out-dir` 隔离测试输出。

供应链回归默认使用隔离 fixture；真实安装包和产品目录由 `sc-integrity` 校验。也可以用 `M2V_TEST_RELEASE_ARTIFACTS=1` 启用测试套件中的真实产物断言。

### 例外审批台账

文件：`scripts/supply-chain-exceptions.json`（顶层数组，当前为空 = 无已审批例外）。

```json
[
  {
    "advisories": ["1117015"],
    "reason": "该 advisory 仅影响构建期工具，不进入发布产物",
    "approvedBy": "<决策人>",
    "approvedAt": "2026-12-02T00:00:00.000Z",
    "reviewAt": "2027-06-02T00:00:00.000Z"
  }
]
```

- `reviewAt` 超过 180 天视为**过期**，该例外不再生效，漏洞重新计入阻断。
- 未列入台账的漏洞 → `scan` FAIL。
- 扫描输出只打印 advisory id/严重度/模块名，**不打印包内容、密钥或配置**。

### 单独运行

```powershell
node scripts/supply-chain.mjs sbom|verify|signing|scan|all
node --test scripts/test/supply-chain.test.mjs
node scripts/release-gate.mjs --only sc-integrity          # 单项复跑
node scripts/release-gate.mjs --only sc-dependency-scan    # 看是否 SKIP 及原因
```
