/**
 * V1.9.4 #342 协同审核节点（前端）：状态机矩阵、防御性解析与横幅源码契约。
 * 后端 API 由 Bruce 落盘（本组件按 mock fetch 注入先行），交互真链路由 QA 双端比对。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  REVIEW_KINDS,
  REVIEW_KIND_LABELS,
  canReviewAction,
  parseReviewState,
  reviewActionMessage,
  reviewBannerText,
  reviewBlockedReason,
  reviewErrorMessage,
  type ReviewAction,
  type ReviewState,
} from '../src/lib/review-state';

const read = (relative: string) => readFileSync(resolve(process.cwd(), 'apps/web/src', relative), 'utf8');
const ACTIONS: ReviewAction[] = ['approve', 'reject', 'modify'];

test('#342 状态机矩阵：只有 awaiting 可操作，其余状态三动作全拒（重复批准/绕过被拒）', () => {
  const awaiting: ReviewState = { status: 'awaiting', kind: 'storyboard' };
  for (const action of ACTIONS) assert.equal(canReviewAction(awaiting, action), true, `awaiting 应允许 ${action}`);

  for (const status of ['none', 'approved', 'rejected'] as const) {
    const state: ReviewState = { status };
    for (const action of ACTIONS) assert.equal(canReviewAction(state, action), false, `${status} 必须拒绝 ${action}`);
    assert.ok(reviewBlockedReason(state).length > 0, `${status} 要给可读原因`);
  }
  assert.equal(canReviewAction(awaiting, 'unknown' as ReviewAction), false, '非法动作拒绝');
  assert.match(reviewBlockedReason({ status: 'approved' }), /已批准/);
  assert.match(reviewBlockedReason({ status: 'rejected' }), /已被拒绝/);
  assert.equal(reviewBlockedReason(awaiting), '', 'awaiting 无阻挡原因');
});

test('#342 防御性解析：未知状态按 none；awaiting + 非法 kind 保留待审（绝不吞掉真实挂起）', () => {
  assert.deepEqual(parseReviewState(null), { status: 'none' });
  assert.deepEqual(parseReviewState('awaiting'), { status: 'none' });
  assert.deepEqual(parseReviewState({ status: 'exploded' }), { status: 'none' });
  assert.deepEqual(parseReviewState([]), { status: 'none' });

  const kept = parseReviewState({ status: 'awaiting', kind: 'not-a-kind', requestedAt: '2026-12-05T10:00:00Z', reason: '等待批准' });
  assert.equal(kept.status, 'awaiting', 'kind 非法也不能吞掉待审态');
  assert.equal(kept.kind, undefined);
  assert.equal(kept.requestedAt, '2026-12-05T10:00:00Z');
  assert.equal(kept.reason, '等待批准');

  const full = parseReviewState({ status: 'approved', kind: 'final', record: { action: 'approve', at: '2026-12-05T11:00:00Z', note: 'ok' } });
  assert.equal(full.record?.action, 'approve');
  assert.equal(full.record?.note, 'ok');
  assert.deepEqual(parseReviewState({ status: 'approved', record: { action: 'bogus', at: 1 } }), { status: 'approved' }, '坏 record 被丢弃但状态保留');
});

test('#342 文案：四节点标签、横幅/成功/失败提示齐全且不虚报', () => {
  assert.deepEqual([...REVIEW_KINDS], ['script', 'storyboard', 'assets', 'final']);
  assert.deepEqual(REVIEW_KIND_LABELS, { script: '文案', storyboard: '分镜', assets: '素材', final: '成片' });

  for (const kind of REVIEW_KINDS) {
    const text = reviewBannerText({ status: 'awaiting', kind });
    assert.match(String(text), new RegExp(REVIEW_KIND_LABELS[kind]));
    assert.match(String(text), /批准后任务才会继续/, `${kind} 横幅必须说明未批准不继续`);
  }
  assert.match(String(reviewBannerText({ status: 'awaiting' })), /任务节点已挂起/, 'kind 缺失降级通用文案，不吞状态');
  assert.equal(reviewBannerText({ status: 'none' }), null, '无待审不渲染');
  assert.equal(reviewBannerText({ status: 'approved' }), null);

  assert.equal(reviewActionMessage('approve'), '已批准，任务继续执行');
  assert.equal(reviewActionMessage('reject'), '已拒绝，任务已停止');
  assert.equal(reviewActionMessage('modify'), '已记录修改，任务继续执行');

  assert.equal(reviewErrorMessage({ code: 'already_reviewed' }), '该节点已批准，无需重复操作');
  assert.equal(reviewErrorMessage({ code: 'not_awaiting' }), '该节点当前不在待审核状态，操作被拒绝');
  assert.equal(reviewErrorMessage({ error: '项目正在执行任务' }), '项目正在执行任务', '后端 error 原样优先');
  assert.equal(reviewErrorMessage({}), '审核操作失败');
});

test('#342 源码契约：横幅组件走同一状态机、mock 可注入、重复动作被挡、项目页已挂载', () => {
  const banner = read('components/review-banner.tsx');
  const editor = read('components/project-editor.tsx');

  // 接口形状：GET 拉状态 + POST 动作（与给 Bruce 的提案一致）。
  assert.match(banner, /`\/api\/projects\/\$\{projectId\}\/review`/, 'GET/POST 同一 review 端点');
  assert.match(banner, /method: 'POST'[\s\S]{0,200}JSON\.stringify\(\{ action \}\)/, 'POST 只发 action');

  // 状态机同源：动作前必须过 canReviewAction；409 文案走 reviewErrorMessage。
  assert.match(banner, /canReviewAction\(state, action\)/, '动作前状态机校验');
  assert.match(banner, /!canReviewAction\(state, 'approve'\)/, '批准按钮按状态禁用');
  assert.match(banner, /reviewErrorMessage\(body\)/, '后端 409 原样映射');
  assert.match(banner, /fetchImpl/, 'mock 接口可注入（后端未落盘先行）');

  // 防重复与忙态：进行中忽略点击；旧后端 404 按无待审静默处理。
  assert.match(banner, /if \(busy\) return;/, '防重复提交');
  assert.match(banner, /response\.ok \? parseReviewState/, '404/失败按 none 静默降级');

  // #342 门可能在页面开着时才打开：轮询 + 回窗刷新，横幅不依赖手动刷新页面。
  assert.match(banner, /setInterval\(\(\) => \{ void load\(\); \}, 5_000\)/, '5s 轮询刷新');
  assert.match(banner, /addEventListener\('focus'/, '回窗刷新');

  // 项目页挂载：待审横幅出现在编辑器顶部（所有 tab 可见）。
  assert.match(editor, /<ReviewBanner projectId=\{data\.id\} \/>/, '项目页挂载横幅');
  assert.match(editor, /import \{ ReviewBanner \} from '\.\/review-banner'/, '导入存在');
});
