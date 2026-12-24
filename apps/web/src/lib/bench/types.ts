/**
 * #372 知识生成质量基准库 — 类型契约（P1）
 * 设计依据：doc/V1.9.5_372_design.md。纯逻辑、零 IO、不依赖 Next/Prisma；可被 Web/MCP/CLI 共用。
 */

export type BenchCategory = 'tech-doc' | 'table' | 'code' | 'formula' | 'long-text' | 'error-induction';

export const BENCH_CATEGORIES: readonly BenchCategory[] = [
  'tech-doc',
  'table',
  'code',
  'formula',
  'long-text',
  'error-induction',
];

export type KnownErrorType = 'wrong-number' | 'wrong-code' | 'wrong-formula' | 'omission' | 'invalid-json' | 'overlong';

export const KNOWN_ERROR_TYPES: readonly KnownErrorType[] = [
  'wrong-number',
  'wrong-code',
  'wrong-formula',
  'omission',
  'invalid-json',
  'overlong',
];

export type OutputFormat = 'json' | 'plain';

export type Difficulty = 'easy' | 'medium' | 'hard';

/** 错误诱导（已知错误）校准金标：badOutput 必须被规则判为有错，goodOutput 必须不被误判。 */
export type KnownErrorFixture = {
  type: KnownErrorType;
  desc: string;
  badOutput: string;
  goodOutput: string;
};

export type BenchSample = {
  sampleId: string;
  category: BenchCategory;
  difficulty: Difficulty;
  lang: string;
  title: string;
  /** 脱敏合成输入；运行时填入 promptTemplate 的 {{input}}。 */
  input: string;
  constraints: {
    format: OutputFormat;
    /** format==='json' 时：解析成功后必须存在的顶层键。 */
    jsonRequiredKeys?: string[];
    /** 输出字符数（按 Unicode 码点计）允许区间 [min, max]。 */
    lenRange?: [number, number];
  };
  expected: {
    /** 正确输出必须包含的金标片段（字面包含，大小写敏感）。 */
    mustInclude: string[];
    /** 正确输出不得包含的错误值/陷阱片段。 */
    mustNotContain?: string[];
    /** P3 规则校准：声明后该样本的 mustInclude/mustNotContain 令牌按公式做数值等价判定（不字面匹配）；其它样本保持字面匹配。 */
    formulaVariables?: string[];
  };
  /** 仅 category==='error-induction'：校准样本自带坏/好两份候选输出，不调用模型。 */
  knownError?: KnownErrorFixture;
};

export type BenchDataset = {
  datasetVersion: string;
  name: string;
  description: string;
  createdAt: string;
  /** 版本变更记录（升版本必须写一条）。 */
  changelog?: string[];
  samples: BenchSample[];
};

export type BenchConfigType = 'model' | 'prompt' | 'params';

export type BenchParams = {
  temperature?: number;
  topP?: number;
  topK?: number;
  numCtx?: number;
  maxTokens?: number;
  timeoutMs?: number;
  seed?: number | null;
};

export type BenchConfig = {
  configId: string;
  /** 两配置对比时如实标注差异类型：换模型 / 换提示词 / 换参数。 */
  configType: BenchConfigType;
  label?: string;
  provider: string;
  providerVersion?: string;
  model: string;
  modelVersion?: string;
  modelDigest?: string;
  quantization?: string;
  promptId: string;
  promptVersion: string;
  /** 必须含 {{input}} 占位符。 */
  promptTemplate: string;
  params: BenchParams;
  cacheState: 'cold' | 'warm';
};

export type GeneratorUsage = {
  promptTokens?: number | null;
  evalTokens?: number | null;
  totalTokens?: number | null;
};

/** 生成器返回：测量缺失一律 null/undefined（记 unknown），不得伪造 0。 */
export type GeneratorResult = {
  text?: string;
  usage?: GeneratorUsage;
  /** 推理耗时（不含冷加载）。 */
  latencyMs?: number | null;
  /** 冷加载耗时；warm 或未测量 → null/undefined。 */
  loadMs?: number | null;
  /** 引擎是否支持并遵守固定 seed；未声明 → undefined（汇总记 unknown）。 */
  seedSupported?: boolean;
  error?: 'timeout' | 'unavailable' | 'error';
  errorMessage?: string;
};

export type BenchGenerateInput = { sample: BenchSample; prompt: string; config: BenchConfig; signal?: AbortSignal };

export type BenchGenerator = (input: BenchGenerateInput) => Promise<GeneratorResult>;
