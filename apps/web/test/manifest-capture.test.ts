/**
 * #373 捕获接线 + 重跑目标映射单测：
 * - 同配置 → diff 零差异（捕获与「当前配置」取值同源，验收锚点「新结果可追踪到输入配置」）；
 * - 十项缺失显式 unknown（种子/工具摘要），软件版本与依赖配置如实落盘；
 * - 写入层按键名脱敏；
 * - 捕获失败绝不打断（旁路记录）；
 * - 重跑目标映射三分支 + 不可识别返回 null；
 * - 执行前原成片快照到新路径（失败不覆盖原成片的兜底证据）。
 *
 * 数据经 M2V_DATA_DIR 隔离到临时目录，不碰仓库 data/。
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  PROMPT_TEMPLATE_VERSION,
  SOFTWARE_VERSION,
  buildManifestParams,
  captureStageManifest,
  currentManifestConfig,
  fingerprintText,
  llmManifestRef,
} from '../src/lib/manifest-capture';
import { dataRoot, rerunTargetFor, snapshotOriginalStoryboard } from '../src/lib/manifest-rerun';
import { MANIFEST_UNKNOWN, diffManifest, listManifests, readManifest } from '../src/lib/manifest-store';

const dataRootDir = mkdtempSync(join(tmpdir(), 'm2v-manifest-capture-'));
process.env.M2V_DATA_DIR = dataRootDir;

after(() => {
  delete process.env.M2V_DATA_DIR;
  rmSync(dataRootDir, { recursive: true, force: true });
});

const params = buildManifestParams({
  settings: { generationMode: 'html', stylePack: null, preferLocalAI: false },
  project: { styleId: 'vivid', importMode: 'single' },
});

async function capturedBy(projectId: string) {
  const page = await listManifests({ projectId });
  assert.equal(page.total, 1, `期望 ${projectId} 恰好一条 manifest`);
  const manifest = await readManifest(page.items[0]!.id);
  assert.ok(manifest);
  return manifest!;
}

test('#373 指纹稳定：同输入同 sha256、异输入必异、前缀可 grep', () => {
  assert.equal(fingerprintText('abc'), fingerprintText('abc'));
  assert.notEqual(fingerprintText('abc'), fingerprintText('abd'));
  assert.match(fingerprintText('abc'), /^sha256:[0-9a-f]{64}$/);
});

test('#373 五项参数归一：html 才算 html、preferLocalAI 仅 true 生效', () => {
  const normalized = buildManifestParams({
    settings: { generationMode: 'standard', preferLocalAI: undefined },
    project: { styleId: 'ink', importMode: 'preserve' },
  });
  assert.deepEqual(normalized, {
    generationMode: 'standard',
    styleId: 'ink',
    stylePack: null,
    importMode: 'preserve',
    preferLocalAI: false,
  });
  assert.equal(params.generationMode, 'html');
  assert.equal(Object.keys(params).length, 5, '参数键集固定：diff 按键名逐项对照');
});

test('#373 模型引用如实：取值为字符串，配置不可用时落 unknown 不编造', () => {
  const ref = llmManifestRef({});
  assert.equal(typeof ref.modelProvider, 'string');
  assert.equal(typeof ref.modelVersion, 'string');
  assert.ok(ref.modelProvider.length > 0 && ref.modelVersion.length > 0);
  const broken = llmManifestRef({ LLM_PROVIDERS: '{不是 JSON' });
  assert.equal(broken.modelProvider, MANIFEST_UNKNOWN);
  assert.equal(broken.modelVersion, MANIFEST_UNKNOWN);
});

test('#373 捕获 ↔ 当前配置同源：同配置 diff 零差异，改来源即 changed', async () => {
  const projectId = 'p-diff-align';
  await captureStageManifest({
    projectId,
    stage: 'storyboard',
    sourceText: '同一份正文',
    projectRevision: 7,
    params,
    artifact: { kind: 'storyboard-json', path: `projects/${projectId}/storyboardJson`, content: 'board-bytes' },
    env: {},
  });
  const stored = await capturedBy(projectId);
  const current = currentManifestConfig({ sourceText: '同一份正文', params, env: {} });

  const zero = diffManifest(stored, current);
  assert.equal(zero.changed, false, `同配置必须零差异：${JSON.stringify(zero.items)}`);

  const moved = diffManifest(stored, currentManifestConfig({ sourceText: '换了正文', params, env: {} }));
  assert.equal(moved.changed, true);
  const source = moved.items.find(item => item.field === '来源指纹');
  assert.ok(source?.changed, '来源指纹变化必须被 diff 捕获');

  const retuned = diffManifest(stored, { ...current, modelVersion: 'other-model' });
  assert.ok(retuned.items.find(item => item.field === '模型版本')?.changed, '模型版本变化必须被 diff 捕获');
});

test('#373 十项红线：种子/工具摘要缺失显式 unknown，软件版本与依赖配置如实落盘', async () => {
  const projectId = 'p-unknown';
  await captureStageManifest({
    projectId,
    stage: 'extract',
    sourceText: '抽取正文',
    projectRevision: 2,
    params,
    artifact: { kind: 'extraction-json', path: `data/projects/${projectId}/extraction.json`, content: '抽取正文' },
    env: {},
  });
  const stored = await capturedBy(projectId);
  assert.equal(stored.randomSeed, MANIFEST_UNKNOWN, '引擎不支持种子 → 显式 unknown，不编造 0');
  assert.equal(stored.toolCallSummary, MANIFEST_UNKNOWN, '#347 接入前显式 unknown，可后补');
  assert.equal(stored.softwareVersion, SOFTWARE_VERSION);
  assert.equal(stored.promptTemplateVersion, PROMPT_TEMPLATE_VERSION);
  assert.equal(stored.projectRevision, 2);
  assert.equal(stored.sourceFingerprint, fingerprintText('抽取正文'));
  assert.equal(stored.artifact.fingerprint, fingerprintText('抽取正文'));
  assert.equal((stored.dependencyConfig as Record<string, string>).node, process.version);
  assert.equal(stored.stage, 'extract');
});

test('#373 写入层脱敏：params 命中密钥键名整值替换，绝不落盘明文', async () => {
  const projectId = 'p-redact';
  await captureStageManifest({
    projectId,
    stage: 'storyboard',
    sourceText: 'x',
    params: { ...params, apiKey: 'sk-明文不该出现' } as typeof params,
    artifact: { kind: 'storyboard-json', path: 'projects/x/storyboardJson', content: 'x' },
    env: {},
  });
  const stored = await capturedBy(projectId);
  const record = stored.params as Record<string, unknown>;
  assert.equal(record.apiKey, '[已脱敏]');
  assert.ok(!JSON.stringify(stored).includes('sk-明文不该出现'), '落盘内容不得含明文密钥');
});

test('#373 捕获是旁路：数据目录不可写时只 warn，绝不打断生成流程', async () => {
  const blocker = join(dataRootDir, 'not-a-directory');
  writeFileSync(blocker, 'x', 'utf8');
  const saved = process.env.M2V_DATA_DIR;
  process.env.M2V_DATA_DIR = blocker; // manifestsDir → <file>/manifests，mkdir 必失败
  try {
    await assert.doesNotReject(() => captureStageManifest({
      projectId: 'p-blocked',
      stage: 'storyboard',
      sourceText: 'x',
      params,
      artifact: { kind: 'storyboard-json', path: 'p', content: 'x' },
      env: {},
    }), '捕获失败必须被吞掉（只 warn），不得向生成链路抛错');
  } finally {
    process.env.M2V_DATA_DIR = saved;
  }
});

test('#373 重跑目标映射：三阶段可执行，路径不可解析/未知阶段返回 null', () => {
  assert.deepEqual(rerunTargetFor({ stage: 'extract', artifact: { kind: '', path: '', fingerprint: '' } }), { kind: 'extract' });
  assert.deepEqual(rerunTargetFor({ stage: 'storyboard', artifact: { kind: '', path: '', fingerprint: '' } }), { kind: 'storyboard' });
  assert.deepEqual(
    rerunTargetFor({ stage: 'scene-regenerate', artifact: { kind: '', path: 'projects/p1/scenes/sc-9', fingerprint: '' } }),
    { kind: 'scene', sceneId: 'sc-9' },
  );
  assert.equal(rerunTargetFor({ stage: 'scene-regenerate', artifact: { kind: '', path: 'projects/p1/storyboardJson', fingerprint: '' } }), null, '场景阶段但路径无 sceneId → 不猜入口');
  assert.equal(rerunTargetFor({ stage: 'voice', artifact: { kind: '', path: '', fingerprint: '' } }), null, '未知阶段 → 不支持重跑');
});

test('#373 执行前快照：原成片写到新路径，空成片返回 null', async () => {
  const target = await snapshotOriginalStoryboard({ projectId: 'p-snap', manifestId: 'mf-snap-1', storyboardJson: '{"scenes":[]}' });
  assert.ok(target, '必须产出新路径');
  assert.ok(target!.startsWith(dataRoot()), `快照必须落在数据根下：${target}`);
  assert.ok(target!.includes(join('projects', 'p-snap', 'rerun', 'mf-snap-1-')));
  assert.ok(existsSync(target!));
  assert.equal(readFileSync(target!, 'utf8'), '{"scenes":[]}');
  assert.equal(
    await snapshotOriginalStoryboard({ projectId: 'p-snap', manifestId: 'mf-snap-2', storyboardJson: null }),
    null,
    '没有成片时返回 null，不造文件',
  );
});
