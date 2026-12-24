/**
 * #373 重跑：目标映射（纯函数，单测覆盖）+ 执行前原成片快照。
 *
 * - `rerunTargetFor`：按 manifest.stage 映射到 pipeline 的重跑入口；识别不了的阶段返回
 *   null（路由报 `rerun_unsupported` 409，绝不猜一个入口硬跑）。
 * - `snapshotOriginalStoryboard`：执行前把原成片拷到**新路径**
 *   `data/projects/<id>/rerun/<mid>-<ts>/storyboard.original.json`——「失败不覆盖原成片」
 *   的兜底证据（pipeline 本身也只在成功时提交，见 runProject 的事务落库）。
 */

import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Manifest } from './manifest-store';

export type RerunTarget =
  | { kind: 'extract' }
  | { kind: 'storyboard' }
  | { kind: 'scene'; sceneId: string };

/** 与 pipeline 捕获点的 artifact.path 约定一一对应。 */
const SCENE_ARTIFACT_PATH = /^projects\/[^/]+\/scenes\/(.+)$/;

/**
 * 阶段 → 重跑目标：
 *   extract          → 重新抽取（processProject startAt=extracting）
 *   storyboard       → 重跑分镜（processProject startAt=storyboarding）
 *   scene-regenerate → 重生成单场景（path 必须能解析出 sceneId，否则 null）
 *   其他/路径不可解析 → null（不支持重跑）
 */
export function rerunTargetFor(manifest: Pick<Manifest, 'stage' | 'artifact'>): RerunTarget | null {
  if (manifest.stage === 'extract') return { kind: 'extract' };
  if (manifest.stage === 'storyboard') return { kind: 'storyboard' };
  if (manifest.stage === 'scene-regenerate') {
    const match = SCENE_ARTIFACT_PATH.exec(manifest.artifact.path);
    if (match?.[1]) return { kind: 'scene', sceneId: match[1] };
    return null;
  }
  return null;
}

/** 与 manifest-store 同款数据根：`M2V_DATA_DIR` 可覆盖（测试隔离），缺省仓库根 data/。 */
export function dataRoot(cwd = process.cwd()): string {
  return process.env.M2V_DATA_DIR ? resolve(process.env.M2V_DATA_DIR) : resolve(cwd, '../..', 'data');
}

/**
 * 执行前快照原成片到新路径；无成片（storyboardJson 为空）返回 null。
 * 返回绝对路径供响应与 QA 断言（「产物写新路径、失败不覆盖原成片」）。
 */
export async function snapshotOriginalStoryboard(input: {
  projectId: string;
  manifestId: string;
  storyboardJson: string | null;
  cwd?: string;
}): Promise<string | null> {
  if (!input.storyboardJson) return null;
  const dir = resolve(dataRoot(input.cwd), 'projects', input.projectId, 'rerun', `${input.manifestId}-${Date.now()}`);
  await mkdir(dir, { recursive: true });
  const target = resolve(dir, 'storyboard.original.json');
  await writeFile(target, input.storyboardJson, 'utf8');
  return target;
}
