/**
 * #373 manifest JSON 文件店单测——Chief 口径逐条落断言：
 * 原子写、损坏留证、ID 唯一、列表分页/上限、导出脱敏（密钥+完整提示词）、
 * 十项缺失显式 unknown、重跑差异四类。
 *
 * 通过 M2V_DATA_DIR 指向临时目录隔离，不碰仓库 data/。
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import {
  MANIFEST_DEFAULT_PAGE_SIZE,
  MANIFEST_EXPORT_MAX_STRING,
  MANIFEST_MAX_PAGE_SIZE,
  MANIFEST_UNKNOWN,
  ManifestStoreError,
  diffManifest,
  exportManifest,
  listManifests,
  manifestsDir,
  readManifest,
  recordManifest,
  type Manifest,
} from '../src/lib/manifest-store';

// 隔离数据目录（须在任何 store 调用前生效；manifestsDir 是惰性求值）。
const dataRoot = mkdtempSync(join(tmpdir(), 'm2v-manifest-test-'));
process.env.M2V_DATA_DIR = dataRoot;

after(() => {
  delete process.env.M2V_DATA_DIR;
  rmSync(dataRoot, { recursive: true, force: true });
});

const base = { projectId: 'p1', stage: 'storyboard' } as const;

test('#373 写读回环 + ID 唯一：显式 id 重复报 409，自动生成互不相同', async () => {
  const first = await recordManifest({ ...base, id: 'mf-fixed-1', sourceFingerprint: 'sha256:aa' });
  assert.equal(first.id, 'mf-fixed-1');
  const readBack = await readManifest('mf-fixed-1');
  assert.deepEqual(readBack, first, '写入什么读出什么');

  await assert.rejects(
    () => recordManifest({ ...base, id: 'mf-fixed-1' }),
    (error: unknown) => error instanceof ManifestStoreError && error.code === 'duplicate_id' && error.status === 409,
    '重复 id 必须拒绝',
  );

  const a = await recordManifest(base);
  const b = await recordManifest(base);
  assert.notEqual(a.id, b.id, '自动生成的 id 互不相同');
  assert.equal(await readManifest('mf-nope'), null, '不存在返回 null');
});

test('#373 十项缺失显式 unknown：绝不编造确定值（issue 红线）', async () => {
  const manifest = await recordManifest({ ...base, id: 'mf-unknown' });
  assert.equal(manifest.sourceFingerprint, MANIFEST_UNKNOWN);
  assert.equal(manifest.projectRevision, MANIFEST_UNKNOWN);
  assert.equal(manifest.modelProvider, MANIFEST_UNKNOWN);
  assert.equal(manifest.modelVersion, MANIFEST_UNKNOWN);
  assert.equal(manifest.promptTemplateVersion, MANIFEST_UNKNOWN);
  assert.equal(manifest.params, MANIFEST_UNKNOWN);
  assert.equal(manifest.randomSeed, MANIFEST_UNKNOWN);
  assert.equal(manifest.toolCallSummary, MANIFEST_UNKNOWN, '#347 未接前显式 unknown');
  assert.equal(manifest.artifact.fingerprint, MANIFEST_UNKNOWN);
  assert.equal(manifest.softwareVersion, MANIFEST_UNKNOWN);
  assert.equal(manifest.dependencyConfig, MANIFEST_UNKNOWN);
  // 有值时如实记录（种子「支持时」语义）
  const withSeed = await recordManifest({ ...base, id: 'mf-seed', randomSeed: 42, toolCallSummary: '3 calls' });
  assert.equal(withSeed.randomSeed, 42);
  assert.equal(withSeed.toolCallSummary, '3 calls');
});

test('#373 写入层脱敏：命中的键整值替换，绝不落盘明文', async () => {
  const manifest = await recordManifest({
    ...base,
    id: 'mf-secret',
    params: { apiKey: 'sk-live-abc123', temperature: 0.7, nested: { token: 'ghp_xyz', prompt: '正常提示词' } },
    dependencyConfig: { PASSWORD: 'hunter2', model: 'qwen3:4b' },
  });
  const raw = JSON.stringify(manifest);
  assert.ok(!raw.includes('sk-live-abc123'), 'apiKey 明文不得落盘');
  assert.ok(!raw.includes('ghp_xyz'), '嵌套 token 明文不得落盘');
  assert.ok(!raw.includes('hunter2'), 'PASSWORD 明文不得落盘');
  assert.equal((manifest.params as Record<string, unknown>).apiKey, '[已脱敏]');
  assert.equal((manifest.params as { nested: Record<string, unknown> }).nested.token, '[已脱敏]');
  assert.equal((manifest.params as Record<string, unknown>).temperature, 0.7, '非敏感键原样保留');
});

test('#373 原子写：落盘后无 .tmp 残留', async () => {
  await recordManifest({ ...base, id: 'mf-atomic' });
  const files = readdirSync(manifestsDir());
  assert.ok(files.includes('mf-atomic.json'), '目标文件在');
  assert.equal(files.filter(name => name.endsWith('.tmp')).length, 0, '原子写不留 .tmp');
});

test('#373 损坏留证：改名 .corrupt-<ts> 后跳过，绝不静默覆盖', async () => {
  const path = join(manifestsDir(), 'mf-broken.json');
  writeFileSync(path, '{ this is not json', 'utf8');

  await assert.rejects(
    () => readManifest('mf-broken'),
    (error: unknown) => error instanceof ManifestStoreError && error.code === 'corrupt' && error.status === 500,
    '读损坏文件必须抛 corrupt',
  );
  const files = readdirSync(manifestsDir());
  assert.ok(files.some(name => name.startsWith('mf-broken.json.corrupt-')), `损坏文件必须留证，实际：${files.join(',')}`);
  assert.ok(!files.includes('mf-broken.json'), '损坏原件已改名离开主文件位');

  const page = await listManifests();
  assert.ok(!page.items.some(item => item.id === 'mf-broken'), '列表跳过损坏项');
});

test('#373 列表分页与上限：total/页大小/倒序/过滤，越界报 invalid_page', async () => {
  // 独立 projectId 隔离：前面用例的实时 createdAt 会干扰种子的倒序断言
  const seedBase = { ...base, projectId: 'pg' };
  let seed = (await listManifests({ projectId: 'pg', pageSize: MANIFEST_MAX_PAGE_SIZE })).total;
  while (seed < 25) {
    await recordManifest({ ...seedBase, id: `mf-page-${seed}`, createdAt: `2026-12-23T10:00:${String(seed).padStart(2, '0')}.000Z` });
    seed += 1;
  }

  const first = await listManifests({ projectId: 'pg', page: 1, pageSize: 20 });
  assert.equal(first.items.length, 20);
  assert.equal(first.total, 25);
  assert.equal(first.page, 1);

  const second = await listManifests({ projectId: 'pg', page: 2, pageSize: 20 });
  assert.equal(second.items.length, 5, '第二页余 5 条');
  assert.equal(second.total, 25);

  // 倒序：createdAt 最大在前
  assert.equal(first.items[0]!.id, 'mf-page-24', 'createdAt 倒序');

  const filtered = await listManifests({ projectId: 'other', pageSize: 50 });
  assert.equal(filtered.total, 0, 'projectId 过滤生效');

  for (const bad of [
    { page: 0 },
    { page: 1.5 },
    { pageSize: 0 },
    { pageSize: MANIFEST_MAX_PAGE_SIZE + 1 },
    { pageSize: -1 },
  ]) {
    await assert.rejects(
      () => listManifests(bad),
      (error: unknown) => error instanceof ManifestStoreError && error.code === 'invalid_page' && error.status === 400,
      `应拒绝：${JSON.stringify(bad)}`,
    );
  }

  const defaults = await listManifests();
  assert.equal(defaults.pageSize, MANIFEST_DEFAULT_PAGE_SIZE, '缺省页大小');
});

test('#373 导出脱敏：信封格式 + 密钥与超长提示词不外带', async () => {
  const longPrompt = '机密提示词'.repeat(200); // 800 字 > 300 阈值
  await recordManifest({
    ...base,
    id: 'mf-export',
    params: { apiKey: 'sk-live-should-never-export', prompt: longPrompt, styleId: 'minimal-tech' },
  });

  const envelope = await exportManifest('mf-export');
  assert.equal(envelope.format, 'm2v.manifest');
  assert.equal(envelope.formatVersion, 1);
  assert.ok(envelope.exportedAt);

  const raw = JSON.stringify(envelope);
  assert.ok(!raw.includes('sk-live-should-never-export'), '导出不含密钥');
  assert.ok(!raw.includes(longPrompt), '导出不含完整提示词');
  assert.ok(raw.includes('已截断'), '超长字符串带截断标记');
  assert.ok(raw.includes('[已脱敏]'), '敏感键带脱敏标记');
  assert.ok(raw.includes('minimal-tech'), '普通参数原样导出');

  await assert.rejects(
    () => exportManifest('mf-nope'),
    (error: unknown) => error instanceof ManifestStoreError && error.code === 'not_found' && error.status === 404,
    '导出不存在的 manifest 报 404',
  );
});

test('#373 重跑差异：模型/提示词/参数/来源四类，unknown 不判 changed', async () => {
  const manifest = await recordManifest({
    ...base,
    id: 'mf-diff',
    modelProvider: 'ollama',
    modelVersion: 'qwen3:4b',
    promptTemplateVersion: 'v1',
    sourceFingerprint: 'sha256:src-1',
    params: { temperature: 0.7, topP: 0.9 },
  });

  const same = diffManifest(manifest, {
    modelProvider: 'ollama',
    modelVersion: 'qwen3:4b',
    promptTemplateVersion: 'v1',
    sourceFingerprint: 'sha256:src-1',
    params: { temperature: 0.7, topP: 0.9 },
  });
  assert.equal(same.changed, false, '全同不应判变化');

  const changed = diffManifest(manifest, {
    modelProvider: 'ollama',
    modelVersion: 'qwen3:8b',
    promptTemplateVersion: 'v2',
    sourceFingerprint: 'sha256:src-2',
    params: { temperature: 0.9, topP: 0.9 },
  });
  assert.equal(changed.changed, true);
  const byField = Object.fromEntries(changed.items.map(item => [item.field, item]));
  assert.equal(byField['模型版本']!.changed, true);
  assert.equal(byField['提示词模板版本']!.changed, true);
  assert.equal(byField['来源指纹']!.changed, true);
  assert.equal(byField['参数.temperature']!.changed, true);
  assert.equal(byField['参数.topP']!.changed, false, '未变参数不误报');

  // unknown 侧：不编造一致，也不误报变化
  const unknownManifest = await recordManifest({ ...base, id: 'mf-diff-unknown' });
  const unknownDiff = diffManifest(unknownManifest, { modelVersion: 'x', params: { a: 1 } });
  assert.equal(unknownDiff.changed, false, '记录侧 unknown 不判 changed（不编造）');
  const unknownItem = unknownDiff.items.find(item => item.field === '模型版本')!;
  assert.equal(unknownItem.recorded, MANIFEST_UNKNOWN);
  assert.equal(unknownItem.current, 'x');
});

// ID 即文件名：公共入口拒绝路径穿越（#368 注入口径）
test('#373 ID 守卫：路径穿越/分隔符 id 拒绝 400 invalid_id', async () => {
  for (const bad of ['../escape', 'a/b', 'a\\b', '.hidden', 'a..b']) {
    await assert.rejects(
      () => readManifest(bad),
      (error: unknown) => error instanceof ManifestStoreError && error.status === 400 && error.code === 'invalid_id',
      `id=${bad} 必须被守卫拒绝`,
    );
  }
  await assert.rejects(
    () => recordManifest({ ...base, id: '../evil' }),
    (error: unknown) => error instanceof ManifestStoreError && error.code === 'invalid_id',
    '写入入口同样过闸',
  );
  // 正常 id 不受影响
  assert.equal(await readManifest('mf-not-here'), null);
});

// 目录存在性 sanity（上面所有用例的共同前提）
test('#373 数据目录落在隔离 temp 根下', () => {
  assert.ok(manifestsDir().startsWith(resolve(dataRoot)), `实际目录：${manifestsDir()}`);
});
