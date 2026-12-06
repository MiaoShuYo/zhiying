/**
 * #474 资料重新导入（后端）纯函数单测：输入校验、资源路径改写、claim 失败归类、
 * staging 路径与锁文案。DB/文件提交链路由 QA 33 项清单端到端覆盖（见契约 §#474）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  PROJECT_BUSY_STATUSES,
  classifyClaimFailure,
  lockMessage,
  rewriteAssetPaths,
  stagedSourcePath,
  validateReplaceInput,
} from '../src/lib/source-replace';

test('#474 文件校验与 create/extractText 同口径', () => {
  for (const extension of ['.pdf', '.md', '.markdown', '.pptx', '.PDF', '.PPTX']) {
    const result = validateReplaceInput({ hasFile: true, fileExtension: extension.toLowerCase(), fileSize: 1024, text: '' });
    assert.equal(result.ok, true, `${extension} 应被接受`);
  }
  const bad = validateReplaceInput({ hasFile: true, fileExtension: '.txt', fileSize: 1024, text: '' });
  assert.equal(bad.ok, false);
  if (!bad.ok) assert.match(bad.error, /目前支持 PDF、PPTX、Markdown/);

  const empty = validateReplaceInput({ hasFile: true, fileExtension: '.pdf', fileSize: 0, text: '' });
  assert.equal(empty.ok, false);
  if (!empty.ok) assert.match(empty.error, /内容为空/);

  const bigMd = validateReplaceInput({ hasFile: true, fileExtension: '.md', fileSize: 5 * 1024 * 1024 + 1, text: '' });
  assert.equal(bigMd.ok, false);
  if (!bigMd.ok) assert.match(bigMd.error, /5 MB/);

  const bigPptx = validateReplaceInput({ hasFile: true, fileExtension: '.pptx', fileSize: 100 * 1024 * 1024 + 1, text: '' });
  assert.equal(bigPptx.ok, false);
  if (!bigPptx.ok) assert.match(bigPptx.error, /100 MB/);

  // 文件存在时 text 不参与（与 create 的 sourceText 取舍一致）。
  assert.equal(validateReplaceInput({ hasFile: true, fileExtension: '.pdf', fileSize: 10, text: '' }).ok, true);
});

test('#474 文本/URL 校验：空、过短、超长拒绝，短 URL 放行', () => {
  assert.equal(validateReplaceInput({ hasFile: false, fileExtension: '', fileSize: 0, text: '   ' }).ok, false);
  const short = validateReplaceInput({ hasFile: false, fileExtension: '', fileSize: 0, text: '太短了' });
  assert.equal(short.ok, false);
  if (!short.ok) assert.match(short.error, /30 到 2000000/);
  assert.equal(validateReplaceInput({ hasFile: false, fileExtension: '', fileSize: 0, text: 'https://a.cn/x' }).ok, true, '短 URL 必须放行');
  const ok = validateReplaceInput({ hasFile: false, fileExtension: '', fileSize: 0, text: 'x'.repeat(30) });
  assert.equal(ok.ok, true);
  const huge = validateReplaceInput({ hasFile: false, fileExtension: '', fileSize: 0, text: 'x'.repeat(2_000_001) });
  assert.equal(huge.ok, false);
});

test('#474 pptx 资源路径 staging→真实项目改写，非 staging 路径不动', () => {
  const stagingId = 'abc123__st1733400000000';
  const assets = [
    { path: `projects/${stagingId}/assets/slide-001.png`, name: 'slide-001.png' },
    { path: 'projects/other-project/assets/keep.png', name: 'keep.png' },
  ];
  const rewritten = rewriteAssetPaths(assets, stagingId, 'abc123');
  assert.equal(rewritten[0].path, 'projects/abc123/assets/slide-001.png');
  assert.equal(rewritten[0].name, 'slide-001.png');
  assert.equal(rewritten[1].path, 'projects/other-project/assets/keep.png', '他人项目路径不得被改写');
  assert.equal(assets[0].path, `projects/${stagingId}/assets/slide-001.png`, '原数组不被原地修改');
});

test('#474 claim 失败归类：状态忙碌优先，其次过期', () => {
  assert.equal(classifyClaimFailure({ currentStatus: 'extracting', currentUpdatedAtIso: '2026-12-05T00:00:00.000Z', expectedUpdatedAt: '2026-12-04T00:00:00.000Z' }), 'project_busy');
  assert.equal(classifyClaimFailure({ currentStatus: 'awaiting_source_review', currentUpdatedAtIso: '2026-12-05T00:00:00.000Z', expectedUpdatedAt: '2026-12-04T00:00:00.000Z' }), 'stale_source');
  assert.equal(classifyClaimFailure({ currentStatus: 'awaiting_source_review', currentUpdatedAtIso: '2026-12-05T00:00:00.000Z', expectedUpdatedAt: '2026-12-05T00:00:00.000Z' }), 'project_busy', 'CAS 失败但对不上过期条件时兜底为忙碌');
  assert.equal(classifyClaimFailure({ currentStatus: 'awaiting_review', currentUpdatedAtIso: '2026-12-05T00:00:00.000Z' }), 'project_busy');
});

test('#474 staging 源文件路径沿用原始扩展名（extractText 按 name 分派）', () => {
  const path = stagedSourcePath('proj__st123', '我的 分享.PPTX');
  assert.match(path, /proj__st123[/\\]source\.pptx$/, '扩展名取自原始文件名并小写');
  assert.match(stagedSourcePath('proj__st123', 'notes.md'), /source\.md$/);
  assert.match(stagedSourcePath('proj__st123', 'noext'), /source\.bin$/, '无扩展名兜底');
});

test('#474 锁文案与 projectLockedResponse 完全一致', () => {
  assert.equal(lockMessage(null), '项目正在执行，完成前不能进行手动修改。');
  assert.equal(lockMessage('extracting · running'), '项目正在执行（extracting · running），完成前不能进行手动修改。');
});

test('#474 忙碌状态集合与 project-lock 语义一致（防止 CAS 漏状态）', () => {
  // project-lock.ts activeStatuses 的同源副本；任何一侧新增状态都应同步这里。
  assert.deepEqual([...PROJECT_BUSY_STATUSES].sort(), ['analyzing', 'created', 'encoding', 'extracting', 'generating_audio', 'rendering', 'storyboarding'].sort());
});

test('#474 extractText 已导出供替换管线复用', async () => {
  const pipeline = await import('../src/lib/pipeline');
  assert.equal(typeof pipeline.extractText, 'function');
});
