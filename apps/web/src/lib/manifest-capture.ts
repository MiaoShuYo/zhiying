/**
 * #373 捕获接线：pipeline 各阶段成功落盘处调 `captureStageManifest()`（Chief 口径③，台账 36a9af9）。
 *
 * 设计要点：
 * - **捕获失败绝不打断生成流程**：recordManifest 包在 try/catch 里，只 warn（生成是主链路，
 *   manifest 是旁路记录）；
 * - 十项缺失显式 unknown（manifest-store 归一化）：本文件刻意**不传** `randomSeed`
 *   （当前引擎不支持种子）与 `toolCallSummary`（#347 调用记录挂账，接入后可后补，
 *   不阻塞本单）——落盘即 `'unknown'`，QA 可直接断言；
 * - 重跑差异的「当前配置」（`currentManifestConfig`）与捕获共用同一组取值
 *   （PROMPT_TEMPLATE_VERSION / fingerprintText / buildManifestParams），保证 diff 对得上：
 *   同配置零差异、改配置才 changed。
 * - 本文件只依赖 node:crypto + manifest-store，不引 db/文件读，纯函数可单测。
 */

import { createHash } from 'node:crypto';
import { readLlmConfig } from './llm/config';
import { MANIFEST_UNKNOWN, recordManifest, type ManifestInput } from './manifest-store';

/** 提示词模板版本：prompt builder（buildStoryboardPrompt / buildRegenerateScenePrompt）变更时递增。 */
export const PROMPT_TEMPLATE_VERSION = 'm2v.prompt.storyboard.v1';

/** 软件版本：随开发分支递增（V1.9.5）。 */
export const SOFTWARE_VERSION = '1.9.5';

/** 正文/产物指纹：`sha256:<hex>`，同输入稳定、异输入必异。 */
export function fingerprintText(text: string): string {
  return `sha256:${createHash('sha256').update(text).digest('hex')}`;
}

/**
 * 模型引用（Provider/版本）：读 LLM 配置；配置不可用时如实落 unknown，绝不编造。
 * `env` 仅测试用（readLlmConfig 同款参数）。
 */
export function llmManifestRef(env?: Record<string, string | undefined>): { modelProvider: string; modelVersion: string } {
  try {
    // readLlmConfig 同步抛错（配置非法）时按 unknown 记录，不影响捕获。
    const config = readLlmConfig(env ?? process.env);
    return { modelProvider: config.defaultProviderId, modelVersion: config.defaultModel };
  } catch {
    return { modelProvider: MANIFEST_UNKNOWN, modelVersion: MANIFEST_UNKNOWN };
  }
}

/** 重跑相关的五个配置项：捕获与 diff 按参数名逐项对照（diffManifest 按 key 展开）。 */
export type ProjectManifestParams = {
  generationMode: 'standard' | 'html';
  styleId: string;
  stylePack: string | null;
  importMode: string;
  preferLocalAI: boolean;
};

/** 由「导入设置 + 项目行」拼出五项参数（纯函数，pipeline 与 API 各自取数后汇聚到这里）。 */
export function buildManifestParams(input: {
  settings: { generationMode?: 'standard' | 'html'; stylePack?: string | null; preferLocalAI?: boolean };
  project: { styleId: string; importMode: string };
}): ProjectManifestParams {
  return {
    generationMode: input.settings.generationMode === 'html' ? 'html' : 'standard',
    styleId: input.project.styleId,
    stylePack: input.settings.stylePack ?? null,
    importMode: input.project.importMode,
    preferLocalAI: input.settings.preferLocalAI === true,
  };
}

export type CurrentManifestConfig = {
  modelProvider: string;
  modelVersion: string;
  promptTemplateVersion: string;
  sourceFingerprint: string;
  params: ProjectManifestParams;
};

/** 重跑差异的「当前配置」：与捕获取值同源（同配置 → diff 零差异）。 */
export function currentManifestConfig(input: {
  sourceText: string;
  params: ProjectManifestParams;
  env?: Record<string, string | undefined>;
}): CurrentManifestConfig {
  return {
    ...llmManifestRef(input.env),
    promptTemplateVersion: PROMPT_TEMPLATE_VERSION,
    sourceFingerprint: fingerprintText(input.sourceText ?? ''),
    params: input.params,
  };
}

export type StageCaptureInput = {
  projectId: string;
  /** 阶段标识：extract / storyboard / scene-regenerate（重跑按它映射目标）。 */
  stage: string;
  sourceText: string;
  projectRevision?: number;
  params: ProjectManifestParams;
  artifact: { kind: string; path: string; /** 内容用于产物指纹；缺省 → fingerprint unknown */ content?: string };
  env?: Record<string, string | undefined>;
};

/**
 * 阶段成功落盘点的捕获入口：失败只 warn，绝不影响生成流程。
 * 不传 randomSeed / toolCallSummary → 落盘显式 `unknown`（issue 红线）。
 */
export async function captureStageManifest(input: StageCaptureInput): Promise<void> {
  try {
    const { modelProvider, modelVersion } = llmManifestRef(input.env);
    const manifestInput: ManifestInput = {
      projectId: input.projectId,
      stage: input.stage,
      sourceFingerprint: fingerprintText(input.sourceText),
      ...(input.projectRevision === undefined ? {} : { projectRevision: input.projectRevision }),
      modelProvider,
      modelVersion,
      promptTemplateVersion: PROMPT_TEMPLATE_VERSION,
      params: input.params,
      artifact: {
        kind: input.artifact.kind,
        path: input.artifact.path,
        ...(input.artifact.content === undefined ? {} : { fingerprint: fingerprintText(input.artifact.content) }),
      },
      softwareVersion: SOFTWARE_VERSION,
      dependencyConfig: { node: process.version },
    };
    await recordManifest(manifestInput);
  } catch (error) {
    console.warn(`[manifest-capture] 捕获失败（不影响生成流程）stage=${input.stage} project=${input.projectId}：`, error instanceof Error ? error.message : error);
  }
}
