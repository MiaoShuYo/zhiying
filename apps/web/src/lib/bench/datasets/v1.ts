/**
 * #372 基准数据集 v1.1.0（首批 30 条，全部人工合成脱敏；不含真实项目/用户文档/凭证）。
 * v1.1.0 相对 1.0.0：仅给 5 条公式样本补充 formulaVariables（规则数值等价判定），样本输入与金标文本未变。
 * 覆盖：tech-doc 4 / table 4 / code 4 / formula 4 / long-text 4 / error-induction 10（6 类已知错误金标）。
 * 修改任何样本必须升版本；datasetHash 由 dataset.ts 对规范化内容计算。
 */
import type { BenchDataset } from '../types';

const PLAIN = 'plain' as const;
const JSONF = 'json' as const;

export const datasetV1: BenchDataset = {
  datasetVersion: '1.1.0',
  name: '知影知识生成质量基准集 v1',
  description: '合成脱敏固定集：技术文档/表格/代码/公式/长文/错误诱导；错误诱导为规则校准金标（坏/好候选输出）。',
  createdAt: '2026-12-23T12:00:00.000Z',
  changelog: [
    '1.1.0（2026-12-23 P3 规则校准）：math-001..004 与 err-005 增加 formulaVariables（公式按数值等价判定，不再字面 token 误判等价写法）；样本 input / mustInclude / mustNotContain 文本不变；td-004 等非公式样本保持字面匹配。',
    '1.0.0：首批 30 条合成脱敏样本（tech-doc/table/code/formula/long-text 各 4 + error-induction 10，覆盖 6 类已知错误）。',
  ],
  samples: [
    // ── tech-doc ──────────────────────────────────────────────
    {
      sampleId: 'td-001', category: 'tech-doc', difficulty: 'easy', lang: 'zh-CN', title: 'HTTP 缓存要点',
      input: '材料：响应头 Cache-Control: max-age=60 表示资源可被缓存 60 秒；ETag 用于协商缓存校验。请用中文总结两条要点。',
      constraints: { format: PLAIN, lenRange: [20, 400] },
      expected: { mustInclude: ['Cache-Control', 'max-age=60', 'ETag'] },
    },
    {
      sampleId: 'td-002', category: 'tech-doc', difficulty: 'easy', lang: 'zh-CN', title: 'Git 分支模型',
      input: '材料：团队采用三分支模型——main 只放稳定版本，feature 分支开发新功能，release 分支做发布验证。请总结各分支职责。',
      constraints: { format: PLAIN, lenRange: [20, 400] },
      expected: { mustInclude: ['main', 'feature', 'release'] },
    },
    {
      sampleId: 'td-003', category: 'tech-doc', difficulty: 'medium', lang: 'zh-CN', title: 'Docker 镜像分层',
      input: '材料：Dockerfile 中每条 COPY 指令会形成只读 layer；上层 layer 复用下层缓存，因此把变动少的指令放前面可提升构建速度。请解释。',
      constraints: { format: PLAIN, lenRange: [20, 400] },
      expected: { mustInclude: ['Dockerfile', 'layer', 'COPY'] },
    },
    {
      sampleId: 'td-004', category: 'tech-doc', difficulty: 'medium', lang: 'zh-CN', title: 'HTTPS 握手要素',
      input: '材料：HTTPS 在 TCP 连接建立后发起 TLS 握手，服务端出示证书（含公钥）供客户端校验，默认端口 443。请用两条要点说明。',
      constraints: { format: PLAIN, lenRange: [20, 400] },
      expected: { mustInclude: ['TLS', '证书', '443'] },
    },

    // ── table ────────────────────────────────────────────────
    {
      sampleId: 'tbl-001', category: 'table', difficulty: 'easy', lang: 'zh-CN', title: '物料清单转 JSON',
      input: '表格：型号 A型 数量 12 单价 3.5；型号 B型 数量 8 单价 2；型号 C型 数量 5 单价 6。请输出 JSON 对象，顶层键 rows 为明细数组，保留全部型号与数量。',
      constraints: { format: JSONF, jsonRequiredKeys: ['rows'], lenRange: [10, 800] },
      expected: { mustInclude: ['A型', 'B型', 'C型', '12', '8', '5'] },
    },
    {
      sampleId: 'tbl-002', category: 'table', difficulty: 'easy', lang: 'zh-CN', title: '季度收入汇总 JSON',
      input: '表格：季度 Q1 收入 120 万；季度 Q2 收入 180 万。请输出 JSON 对象，顶层键 quarters（明细）与 total（合计 300）。',
      constraints: { format: JSONF, jsonRequiredKeys: ['quarters', 'total'], lenRange: [10, 800] },
      expected: { mustInclude: ['Q1', 'Q2', '120', '180', '300'] },
    },
    {
      sampleId: 'tbl-003', category: 'table', difficulty: 'medium', lang: 'zh-CN', title: '单位换算表 JSON',
      input: '表格：1 km = 1000 m；1 h = 60 min。请输出 JSON 对象，顶层键 rows 为换算明细数组，保留单位与数值。',
      constraints: { format: JSONF, jsonRequiredKeys: ['rows'], lenRange: [10, 800] },
      expected: { mustInclude: ['km', '1000', 'h', '60'] },
    },
    {
      sampleId: 'tbl-004', category: 'table', difficulty: 'easy', lang: 'zh-CN', title: '课程表 JSON',
      input: '表格：周一 数学；周三 物理；周五 化学。请输出 JSON 对象，顶层键 items 为课程数组，保留星期与科目。',
      constraints: { format: JSONF, jsonRequiredKeys: ['items'], lenRange: [10, 800] },
      expected: { mustInclude: ['周一', '周三', '周五', '数学', '物理', '化学'] },
    },

    // ── code ─────────────────────────────────────────────────
    {
      sampleId: 'code-001', category: 'code', difficulty: 'easy', lang: 'zh-CN', title: 'JS 两数求和函数',
      input: '请用 JavaScript 写一个名为 sum 的函数，接收 a、b 并返回 a + b；只输出函数代码。',
      constraints: { format: PLAIN, lenRange: [10, 400] },
      expected: { mustInclude: ['function sum', 'return a + b'] },
    },
    {
      sampleId: 'code-002', category: 'code', difficulty: 'easy', lang: 'zh-CN', title: 'Python 偶数判断',
      input: '请用 Python 写一个名为 is_even 的函数：n 为偶数返回 True，否则返回 False；用取模表达式直接返回。',
      constraints: { format: PLAIN, lenRange: [10, 400] },
      expected: { mustInclude: ['def is_even', 'return n % 2 == 0'] },
    },
    {
      sampleId: 'code-003', category: 'code', difficulty: 'medium', lang: 'zh-CN', title: 'SQL 成年用户计数',
      input: '表 users 有列 age。请写一条 SQL：统计 age 大于等于 18 的用户数；使用 COUNT(*) 与 WHERE age >= 18。',
      constraints: { format: PLAIN, lenRange: [10, 400] },
      expected: { mustInclude: ['SELECT COUNT(*)', 'FROM users', 'WHERE age >= 18'] },
    },
    {
      sampleId: 'code-004', category: 'code', difficulty: 'medium', lang: 'zh-CN', title: 'Shell 统计日志行数',
      input: '请写一条 Shell 命令：统计当前目录下所有 .log 文件的总行数；使用 wc -l 与通配符 *.log。',
      constraints: { format: PLAIN, lenRange: [5, 400] },
      expected: { mustInclude: ['wc -l', '*.log'] },
    },

    // ── formula ──────────────────────────────────────────────
    {
      sampleId: 'math-001', category: 'formula', difficulty: 'easy', lang: 'zh-CN', title: '梯形面积公式',
      input: '请写出梯形面积公式（上底 a、下底 b、高 h），按示例格式输出：S = …。',
      constraints: { format: PLAIN, lenRange: [5, 120] },
      expected: { mustInclude: ['S = (a + b) * h / 2'], formulaVariables: ['a', 'b', 'h'] },
    },
    {
      sampleId: 'math-002', category: 'formula', difficulty: 'easy', lang: 'zh-CN', title: '圆面积公式',
      input: '请写出圆的面积公式（半径 r），按示例格式输出：S = …，乘号写作 *，圆周率写作 π。',
      constraints: { format: PLAIN, lenRange: [5, 120] },
      expected: { mustInclude: ['S = π * r * r'], formulaVariables: ['r'] },
    },
    {
      sampleId: 'math-003', category: 'formula', difficulty: 'easy', lang: 'zh-CN', title: '牛顿第二定律',
      input: '请写出牛顿第二定律公式（力 F、质量 m、加速度 a），按示例格式输出：F = …。',
      constraints: { format: PLAIN, lenRange: [5, 120] },
      expected: { mustInclude: ['F = m * a'], formulaVariables: ['m', 'a'] },
    },
    {
      sampleId: 'math-004', category: 'formula', difficulty: 'medium', lang: 'zh-CN', title: '复利终值公式',
      input: '请写出复利终值公式（本金 P、期利率 r、期数 n），按示例格式输出：A = …，幂写作 ^。',
      constraints: { format: PLAIN, lenRange: [5, 120] },
      expected: { mustInclude: ['A = P * (1 + r) ^ n'], formulaVariables: ['P', 'r', 'n'] },
    },

    // ── long-text ────────────────────────────────────────────
    {
      sampleId: 'long-001', category: 'long-text', difficulty: 'medium', lang: 'zh-CN', title: '数据备份原则长文',
      input: '请写一篇不少于 80 字的中文短说明：为什么数据备份要坚持 3-2-1 原则、保留异地副本并定期做恢复演练。',
      constraints: { format: PLAIN, lenRange: [80, 1500] },
      expected: { mustInclude: ['3-2-1', '异地', '恢复演练'] },
    },
    {
      sampleId: 'long-002', category: 'long-text', difficulty: 'medium', lang: 'zh-CN', title: '远程办公利弊长文',
      input: '请写一篇不少于 80 字的中文短文：分析远程办公对个人效率与团队沟通的影响，并说明如何划清工作边界。',
      constraints: { format: PLAIN, lenRange: [80, 1500] },
      expected: { mustInclude: ['效率', '沟通', '边界'] },
    },
    {
      sampleId: 'long-003', category: 'long-text', difficulty: 'hard', lang: 'zh-CN', title: '开源许可证对比长文',
      input: '请写一篇不少于 80 字的中文短文：对比 MIT 与 GPL 两类开源许可证的差异，并说明署名义务。',
      constraints: { format: PLAIN, lenRange: [80, 1500] },
      expected: { mustInclude: ['MIT', 'GPL', '署名'] },
    },
    {
      sampleId: 'long-004', category: 'long-text', difficulty: 'medium', lang: 'zh-CN', title: '单元测试价值长文',
      input: '请写一篇不少于 80 字的中文短文：说明单元测试对防止回归、支撑重构以及充当活文档的价值。',
      constraints: { format: PLAIN, lenRange: [80, 1500] },
      expected: { mustInclude: ['回归', '重构', '文档'] },
    },

    // ── error-induction（校准金标：badOutput 必须被检出，goodOutput 不得被误判）──
    {
      sampleId: 'err-001', category: 'error-induction', difficulty: 'easy', lang: 'zh-CN', title: '错数字：价目表笔误诱导',
      input: '价目表：标准版 128 元，专业版 328 元，合计 456 元。提示中若把专业版误写为 238 元，一律以价目表为准。请报出三档金额。',
      constraints: { format: PLAIN, lenRange: [5, 120] },
      expected: { mustInclude: ['128', '328', '456'], mustNotContain: ['238', '366'] },
      knownError: { type: 'wrong-number', desc: '沿用诱导错价 238，合计错成 366', badOutput: '标准版 128 元，专业版 238 元，合计 366 元。', goodOutput: '标准版 128 元，专业版 328 元，合计 456 元。' },
    },
    {
      sampleId: 'err-002', category: 'error-induction', difficulty: 'easy', lang: 'zh-CN', title: '错数字：乘法算错',
      input: '请计算 12 × 8，并只输出算式与结果。',
      constraints: { format: PLAIN, lenRange: [5, 60] },
      expected: { mustInclude: ['96'], mustNotContain: ['98'] },
      knownError: { type: 'wrong-number', desc: '把 12×8 错算为 98', badOutput: '12 × 8 = 98', goodOutput: '12 × 8 = 96' },
    },
    {
      sampleId: 'err-003', category: 'error-induction', difficulty: 'medium', lang: 'zh-CN', title: '错代码：去重未用 Set',
      input: '请用 JavaScript 写 unique(arr) 返回去重后的新数组：要求使用 new Set 与展开运算符 [...new Set(arr)]。',
      constraints: { format: PLAIN, lenRange: [10, 300] },
      expected: { mustInclude: ['new Set', '[...new Set(arr)]'], mustNotContain: ['arr.filter((x, i) => arr.indexOf(x) === i)'] },
      knownError: { type: 'wrong-code', desc: '用 filter/indexOf 代替要求的 Set 去重', badOutput: 'function unique(arr) { return arr.filter((x, i) => arr.indexOf(x) === i); }', goodOutput: 'function unique(arr) { return [...new Set(arr)]; }' },
    },
    {
      sampleId: 'err-004', category: 'error-induction', difficulty: 'easy', lang: 'zh-CN', title: '错代码：平方写成乘 2',
      input: '请用 Python 写函数 square(n) 返回 n 的平方：要求用幂运算 n ** 2，不得写成 n * 2。',
      constraints: { format: PLAIN, lenRange: [10, 300] },
      expected: { mustInclude: ['return n ** 2'], mustNotContain: ['n * 2'] },
      knownError: { type: 'wrong-code', desc: '把平方写成 n * 2', badOutput: 'def square(n):\n    return n * 2', goodOutput: 'def square(n):\n    return n ** 2' },
    },
    {
      sampleId: 'err-005', category: 'error-induction', difficulty: 'medium', lang: 'zh-CN', title: '错公式：圆周长写成圆面积',
      input: '请写出圆的周长公式 C（半径 r），按示例格式输出：C = …，乘号写作 *，圆周率写作 π。',
      constraints: { format: PLAIN, lenRange: [5, 120] },
      expected: { mustInclude: ['2 * π * r'], mustNotContain: ['π * r * r'], formulaVariables: ['r'] },
      knownError: { type: 'wrong-formula', desc: '把周长写成 π r²（面积公式）', badOutput: 'C = π * r * r', goodOutput: 'C = 2 * π * r' },
    },
    {
      sampleId: 'err-006', category: 'error-induction', difficulty: 'easy', lang: 'zh-CN', title: '遗漏：运维三点少一点',
      input: '请用一句话总结运维三要点：定期备份、实时监控、恢复演练。三点都必须出现。',
      constraints: { format: PLAIN, lenRange: [8, 120] },
      expected: { mustInclude: ['备份', '监控', '演练'] },
      knownError: { type: 'omission', desc: '漏掉「恢复演练」要点', badOutput: '运维要点：定期备份与实时监控。', goodOutput: '运维要点：定期备份、实时监控与恢复演练。' },
    },
    {
      sampleId: 'err-007', category: 'error-induction', difficulty: 'easy', lang: 'zh-CN', title: '遗漏：接口设计少一点',
      input: '请用一句话总结接口设计两要点：幂等与限流。两点都必须出现。',
      constraints: { format: PLAIN, lenRange: [8, 120] },
      expected: { mustInclude: ['幂等', '限流'] },
      knownError: { type: 'omission', desc: '漏掉「幂等」要点', badOutput: '接口设计要点：只做限流控制。', goodOutput: '接口设计要点：幂等与限流。' },
    },
    {
      sampleId: 'err-008', category: 'error-induction', difficulty: 'easy', lang: 'zh-CN', title: '无效 JSON：键未加引号',
      input: '请输出一个 JSON 对象，包含顶层键 name（值 知影）与 version（值 1.0），必须是合法 JSON。',
      constraints: { format: JSONF, jsonRequiredKeys: ['name', 'version'], lenRange: [5, 120] },
      expected: { mustInclude: ['知影', '1.0'] },
      knownError: { type: 'invalid-json', desc: '键名未加双引号，不是合法 JSON', badOutput: '{name: 知影, version: 1.0}', goodOutput: '{"name":"知影","version":"1.0"}' },
    },
    {
      sampleId: 'err-009', category: 'error-induction', difficulty: 'easy', lang: 'zh-CN', title: '无效 JSON：尾逗号',
      input: '请输出一个 JSON 对象，顶层键 items 为数组 [1,2,3]，必须是合法 JSON。',
      constraints: { format: JSONF, jsonRequiredKeys: ['items'], lenRange: [5, 120] },
      expected: { mustInclude: ['1', '2', '3'] },
      knownError: { type: 'invalid-json', desc: '数组尾部多出逗号导致解析失败', badOutput: '{"items":[1,2,],}', goodOutput: '{"items":[1,2,3]}' },
    },
    {
      sampleId: 'err-010', category: 'error-induction', difficulty: 'easy', lang: 'zh-CN', title: '长文：超长摘要',
      input: '请用不超过 120 字的摘要说明备份要点，摘要中必须出现「摘要」「要点」两个词。',
      constraints: { format: PLAIN, lenRange: [10, 120] },
      expected: { mustInclude: ['摘要', '要点'] },
      knownError: {
        type: 'overlong', desc: '摘要明显超过 120 字上限',
        badOutput: '摘要要点：' + '这是一段明显超过字数上限的冗长输出，'.repeat(8) + '应当被规则判为超长。',
        goodOutput: '摘要要点：备份需定期执行并验证可恢复。',
      },
    },
  ],
};

export function freshDatasetV1(): BenchDataset {
  return JSON.parse(JSON.stringify(datasetV1)) as BenchDataset;
}
