/**
 * #345 质量审核引擎单测——不碰 DB、不发网络（检查器与执行器全部注入）。
 * 覆盖 Chief 三要求：① 真回滚（磁盘快照可恢复）② unknown 不假报通过
 * ③ 定向修复「其他 scene 零变化」必须在多场景项目上成立。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildReport, contentMatchUnknown, findingKey, fromPreflight, fromQcIssues,
  fromPronunciationScenes, fromVisualReport, restoreSnapshot, runQualityFix, saveSnapshot,
  type QualityFinding, type QualityReport,
} from '../src/lib/quality-audit';

const finding = (over: Partial<QualityFinding>): QualityFinding => ({
  key: findingKey('subtitle', 'caption_overflow', 's1', 0),
  checker: 'subtitle',
  code: 'caption_overflow',
  severity: 'warning',
  location: { sceneId: 's1', cueIndex: 0 },
  evidence: '第 1 条字幕预计超过两行',
  fixSuggestion: '打开字幕面板调整',
  fixAction: 'manual',
  status: 'open',
  ...over,
});

const reportWith = (findings: QualityFinding[], phase: 'preflight' | 'post-render' = 'preflight'): QualityReport =>
  buildReport({ phase, findings, checkerVersions: { test: 'v1' } });

// ────────────────────────────── 归一化 ──────────────────────────────

test('归一化：preflight/qc/visual/读音四路映射到统一契约，去重键稳定', () => {
  const pre = fromPreflight([
    { code: 'missing_audio', severity: 'error', message: '场景1还没有生成语音', sceneId: 's1', fix: 'generate_audio' },
    { code: 'caption_overflow', severity: 'warning', message: '字幕超两行', sceneId: 's1', cueIndex: 2, fix: 'open_captions' },
  ]);
  assert.equal(pre[0]!.checker, 'audio');
  assert.equal(pre[0]!.fixAction, 'regenerate_audio');
  assert.equal(pre[1]!.checker, 'subtitle');
  assert.equal(pre[1]!.fixAction, 'manual');
  assert.equal(pre[1]!.key, 'subtitle:caption_overflow:s1:2');

  const qc = fromQcIssues([
    { code: 'audio_duration_mismatch', severity: 'error', scene: { id: 's2' } as never, index: 1, fix: 'audition_audio' },
    { code: 'audio_missing', severity: 'error', scene: { id: 's3' } as never, index: 2, fix: 'regenerate_audio' },
  ]);
  assert.equal(qc[0]!.checker, 'av-sync');
  assert.equal(qc[1]!.checker, 'audio');

  const visual = fromVisualReport({
    findings: [
      { code: 'black-frame', severity: 'error', message: '黑帧', fixable: true, location: { sceneId: 's2', frame: 90 } },
      { code: 'render-overflow', severity: 'warning', message: '溢出', fixable: false, location: { sceneId: 's3' } },
    ],
  });
  assert.equal(visual[0]!.checker, 'black-frame');
  assert.equal(visual[0]!.fixAction, 'regenerate_scene');
  assert.equal(visual[1]!.fixAction, 'manual');

  const pron = fromPronunciationScenes([
    { id: 's1', audioSrc: '/audio/a.mp3', pronunciationWarnings: ['声调匹配置信度低'] },
    { id: 's2' },
  ]);
  assert.equal(pron.findings.length, 1);
  assert.equal(pron.findings[0]!.checker, 'pronunciation');
  assert.equal(pron.hasAudio, true);

  // 去重：同 key 只留首个
  const report = reportWith([pre[1]!, { ...pre[1]! }]);
  assert.equal(report.findings.length, 1);
});

test('unknown 不假报：content-match 不可用 → status=unknown 且计入 summary，绝不落 open/pass', () => {
  const report = reportWith(contentMatchUnknown('LLM 连接失败'));
  assert.equal(report.findings[0]!.status, 'unknown');
  assert.equal(report.summary.unknown, 1);
  assert.equal(report.summary.open, 0);
  assert.match(report.findings[0]!.evidence, /LLM 连接失败/);
  assert.match(report.findings[0]!.fixSuggestion, /不视为通过/);
});

// ────────────────────────────── 快照与真回滚 ──────────────────────────────

test('快照：restoreSnapshot 真还原文件——修改被覆盖、修复期新建的文件被删除', async () => {
  const root = await mkdtemp(join(tmpdir(), 'q345-snap-'));
  try {
    const source = join(root, 'audio.mp3');
    await writeFile(source, 'ORIGINAL');
    const snap = await saveSnapshot({ snapshotRoot: root, projectId: 'p1', storyboardJson: '{"v":1}', filePaths: [source] });

    await writeFile(source, 'CORRUPTED');            // 修复改动
    const created = join(root, 'new-file.txt');
    const snap2 = await saveSnapshot({ snapshotRoot: root, projectId: 'p1', storyboardJson: null, filePaths: [created] });
    await writeFile(created, 'created-by-fix');      // 快照之后才新建（修复期产物）

    let restoredJson = '';
    await restoreSnapshot(snap, async json => { restoredJson = json; });
    assert.equal(await readFile(source, 'utf8'), 'ORIGINAL', '文件必须真还原');
    assert.equal(restoredJson, '{"v":1}', 'storyboard 必须真还原');

    await restoreSnapshot(snap2, async () => {});
    await assert.rejects(access(created), '修复期新建的文件必须被删掉');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ────────────────────────────── 修复流水线 ──────────────────────────────

/** 三场景内存项目：executor 只允许改 s2。 */
function tripleSceneProject() {
  const state = { store: JSON.stringify({ s1: 'scene-one-original', s2: 'scene-two-original', s3: 'scene-three-original' }) };
  return {
    state,
    get: async () => state.store,
    write: async (json: string) => { state.store = json; },
    scenes: () => JSON.parse(state.store) as Record<string, string>,
  };
}

const baseTarget = () => finding({ key: findingKey('subtitle', 'x', 's2'), location: { sceneId: 's2' }, fixAction: 'regenerate_scene' });

test('定向修复：多场景项目里只有命中 scene 变化，其余 scene 逐字节不变', async () => {
  const project = tripleSceneProject();
  const root = await mkdtemp(join(tmpdir(), 'q345-fix-'));
  try {
    const target = baseTarget();
    const baseline = reportWith([target]);
    const { results } = await runQualityFix({
      projectId: 'p1',
      snapshotRoot: root,
      baseline,
      targets: [target],
      executors: {
        regenerate_scene: async () => {
          const scenes = project.scenes();
          scenes.s2 = 'scene-two-FIXED';
          await project.write(JSON.stringify(scenes));
        },
      },
      recheck: async () => reportWith([]), // 复审：目标清零、零新 error
      writeStoryboard: project.write,
      getStoryboardJson: project.get,
      collectFiles: () => [],
      maxRetries: 2,
    });

    assert.equal(results[0]!.status, 'fixed');
    const scenes = project.scenes();
    assert.equal(scenes.s2, 'scene-two-FIXED', '命中场景被修复');
    assert.equal(scenes.s1, 'scene-one-original', '未命中的 s1 必须逐字节不变');
    assert.equal(scenes.s3, 'scene-three-original', '未命中的 s3 必须逐字节不变');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('真回滚：复审出现任何新增 error → storyboard 与文件一起还原，status=failed 且证据写明回滚', async () => {
  const project = tripleSceneProject();
  const root = await mkdtemp(join(tmpdir(), 'q345-rb-'));
  try {
    const target = baseTarget();
    const baseline = reportWith([target]);
    const sideEffect = join(root, 'side-effect.txt');
    await writeFile(sideEffect, 'pre-fix');

    const { results } = await runQualityFix({
      projectId: 'p1',
      snapshotRoot: root,
      baseline,
      targets: [target],
      executors: {
        regenerate_scene: async () => {
          const scenes = project.scenes();
          scenes.s2 = 'scene-two-BROKEN';           // 修复把 s2 改坏
          await project.write(JSON.stringify(scenes));
          await writeFile(sideEffect, 'broken-by-fix');
        },
      },
      // 复审：s2 变 broken → 产生基线没有的新增 error key
      recheck: async () => reportWith([
        target,
        finding({ key: findingKey('asset', 'regression', 's2'), severity: 'error', location: { sceneId: 's2' } }),
      ]),
      writeStoryboard: project.write,
      getStoryboardJson: project.get,
      collectFiles: () => [sideEffect],
      maxRetries: 2,
    });

    assert.equal(results[0]!.status, 'failed');
    assert.match(results[0]!.evidence, /回滚/);
    assert.match(results[0]!.evidence, /regression/);
    assert.equal(project.scenes().s2, 'scene-two-original', 'storyboard 必须真回滚到修复前');
    assert.equal(project.scenes().s1, 'scene-one-original');
    assert.equal(await readFile(sideEffect, 'utf8'), 'pre-fix', '副作用文件必须真回滚');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('重试上限：执行器始终不清零 → attempts 用满 maxRetries 后 failed（默认 2、可配 1）', async () => {
  const project = tripleSceneProject();
  const root = await mkdtemp(join(tmpdir(), 'q345-retry-'));
  try {
    for (const maxRetries of [1, 2]) {
      const target = baseTarget();
      let calls = 0;
      const { results } = await runQualityFix({
        projectId: 'p1',
        snapshotRoot: root,
        baseline: reportWith([target]),
        targets: [target],
        executors: { regenerate_scene: async () => { calls += 1; } },
        recheck: async () => reportWith([target]), // 永远清不掉、无新增 error
        writeStoryboard: project.write,
        getStoryboardJson: project.get,
        collectFiles: () => [],
        maxRetries,
      });
      assert.equal(results[0]!.attempts, maxRetries, `maxRetries=${maxRetries} 必须用满`);
      assert.equal(results[0]!.status, 'failed');
      assert.equal(calls, maxRetries);
      assert.match(results[0]!.evidence, /耗尽/);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('执行器抛错 → 先真回滚再 failed，不留半成品', async () => {
  const project = tripleSceneProject();
  const root = await mkdtemp(join(tmpdir(), 'q345-throw-'));
  try {
    const target = baseTarget();
    project.state.store = JSON.stringify({ s1: 'scene-one-original', s2: 'scene-two-original', s3: 'scene-three-original' });
    const { results } = await runQualityFix({
      projectId: 'p1',
      snapshotRoot: root,
      baseline: reportWith([target]),
      targets: [target],
      executors: {
        regenerate_scene: async () => {
          const scenes = project.scenes();
          scenes.s2 = 'half-done';
          await project.write(JSON.stringify(scenes));
          throw new Error('上游 LLM 挂了');
        },
      },
      recheck: async () => reportWith([target]),
      writeStoryboard: project.write,
      getStoryboardJson: project.get,
      collectFiles: () => [],
      maxRetries: 2,
    });
    assert.equal(results[0]!.status, 'failed');
    assert.match(results[0]!.evidence, /上游 LLM 挂了/);
    assert.equal(project.scenes().s2, 'scene-two-original', '执行器失败也必须回滚');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('manual → manual_needed、无执行器 → manual_needed、none → skipped（不假装已修）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'q345-states-'));
  try {
    const project = tripleSceneProject();
    const manual = finding({ key: findingKey('subtitle', 'm', 's1'), fixAction: 'manual' });
    const noExecutor = finding({ key: findingKey('audio', 'a', 's3'), fixAction: 'regenerate_audio' });
    const none = finding({ key: findingKey('content-match', 'u'), fixAction: 'none' });
    const { results } = await runQualityFix({
      projectId: 'p1',
      snapshotRoot: root,
      baseline: reportWith([manual, noExecutor]),
      targets: [manual, noExecutor, none],
      executors: {}, // regenerate_audio 无执行器
      recheck: async () => reportWith([manual, noExecutor]),
      writeStoryboard: project.write,
      getStoryboardJson: project.get,
      collectFiles: () => [],
      maxRetries: 2,
    });
    const byKey = new Map(results.map(r => [r.key, r]));
    assert.equal(byKey.get(manual.key)!.status, 'manual_needed');
    assert.equal(byKey.get(noExecutor.key)!.status, 'manual_needed');
    assert.equal(byKey.get(none.key)!.status, 'skipped');
    assert.equal(byKey.get(none.key)!.attempts, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
