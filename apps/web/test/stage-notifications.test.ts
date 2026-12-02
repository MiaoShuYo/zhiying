/**
 * V1.9.2 #335: stage-completion desktop notifications.
 *
 * The polling/Notification wiring is a thin shell; the rules that matter are in
 * `lib/stage-notifications.ts` and are covered here. The shell's required wiring
 * (5s poll, /api/tasks?limit=100, cache no-store, visibility catch-up, layout
 * mount) is asserted against the source, since node:test has no browser.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  ASKED_STORAGE_KEY,
  CLAIM_KEY_PREFIX,
  MAX_SENT_KEYS,
  NOTIFICATION_LOCK_NAME,
  NOTIFICATION_TITLE,
  SENT_STORAGE_KEY,
  STAGE_NOTIFICATION_LABELS,
  appendSentKey,
  canNotify,
  deliverStageNotifications,
  markAsked,
  notificationGuidance,
  notificationTroubleshooting,
  parseSentKeys,
  permissionState,
  readAsked,
  readSentKeys,
  requestNotificationPermission,
  serializeSentKeys,
  shouldRequestPermission,
  stageNotification,
  transitionNotifications,
  writeSentKeys,
  type LockManagerLike,
  type NotificationPermissionApi,
  type NotificationStorage,
  type StageTask,
} from '../src/lib/stage-notifications';

const task = (id: string, kind: string, status: string, projectName = '项目A'): StageTask => ({ id, kind, status, stage: 'running', projectName });
const done = (id: string, kind: string, projectName = '项目A'): StageTask => task(id, kind, 'completed', projectName);

function memoryStorage(seed: Record<string, string> = {}): NotificationStorage & { data: Map<string, string> } {
  const data = new Map(Object.entries(seed));
  return {
    data,
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => { data.set(key, value); },
    removeItem: key => { data.delete(key); },
  };
}

function fakeNotificationApi(permission: string, next: string | Error = permission): NotificationPermissionApi & { calls: number } {
  const api = {
    calls: 0,
    permission,
    async requestPermission() { api.calls += 1; if (next instanceof Error) throw next; return next; },
  };
  return api;
}

/** Web Locks stand-in: callbacks run one after another, like the real API. */
function serialLockManager(): LockManagerLike & { requests: number } {
  let tail: Promise<unknown> = Promise.resolve();
  const manager: LockManagerLike & { requests: number } = {
    requests: 0,
    request<T>(_name: string, _options: { mode: 'exclusive' }, callback: () => Promise<T> | T): Promise<T> {
      manager.requests += 1;
      const run: Promise<T> = tail.then(() => callback());
      tail = run.then(() => undefined, () => undefined);
      return run;
    },
  };
  return manager;
}

// ---------------------------------------------------------------------------
// #335-1 single stage completion
// ---------------------------------------------------------------------------

test('[#335-1] each supported stage completes with 知影 / {阶段}已完成', () => {
  assert.equal(NOTIFICATION_TITLE, '知影');
  assert.deepEqual(STAGE_NOTIFICATION_LABELS, { storyboard: '故事板生成', tts: '场景语音生成', render: '视频渲染' });
  const cases: [string, string][] = [['storyboard', '故事板生成已完成'], ['tts', '场景语音生成已完成'], ['render', '视频渲染已完成']];
  for (const [kind, body] of cases) {
    const notification = stageNotification(done(`job-${kind}`, kind));
    assert.deepEqual(notification, { key: `job-${kind}`, title: '知影', body });
  }
  // Only completed applies; a finished execution still keys by jobId.
  assert.equal(stageNotification(task('job-1', 'storyboard', 'running')), null);
  assert.equal(stageNotification(task('job-2', 'unknown-kind', 'completed')), null);
});

// ---------------------------------------------------------------------------
// #335-2 full flow: every stage completion is announced, none missing
// ---------------------------------------------------------------------------

test('[#335-2] a multi-stage flow announces every stage exactly once', () => {
  const first = [task('sb', 'storyboard', 'running'), task('tts', 'tts', 'running'), task('render', 'render', 'queued')];
  const baseline = transitionNotifications(new Map(), first);
  assert.deepEqual(baseline.notifications, [], 'first snapshot is a baseline only');

  const completed = [done('sb', 'storyboard'), done('tts', 'tts'), done('render', 'render')];
  const step = transitionNotifications(baseline.next, completed);
  assert.deepEqual(step.notifications.map(item => item.body), ['故事板生成已完成', '场景语音生成已完成', '视频渲染已完成']);
  assert.deepEqual(step.notifications.map(item => item.key), ['sb', 'tts', 'render']);

  // Stages finishing in separate polls are each announced when they finish.
  const second = transitionNotifications(baseline.next, [done('sb', 'storyboard'), task('tts', 'tts', 'running'), task('render', 'render', 'running')]);
  assert.deepEqual(second.notifications.map(item => item.key), ['sb']);
  const third = transitionNotifications(second.next, [done('sb', 'storyboard'), done('tts', 'tts'), done('render', 'render')]);
  assert.deepEqual(third.notifications.map(item => item.key), ['tts', 'render']);
});

test('[#335-2] the first snapshot records history instead of replaying it', () => {
  const result = transitionNotifications(new Map(), [done('old', 'storyboard'), done('older', 'render')]);
  assert.deepEqual(result.notifications, []);
  assert.equal(result.next.get('old'), 'completed');
  assert.equal(result.next.get('older'), 'completed');
});

// ---------------------------------------------------------------------------
// #335-3 dedupe: repeated polls, refresh, multiple tabs
// ---------------------------------------------------------------------------

test('[#335-3] repeated polls of the same snapshot do not repeat a notification', () => {
  const first = transitionNotifications(new Map(), [task('job', 'storyboard', 'running')]);
  const completed = transitionNotifications(first.next, [done('job', 'storyboard')]);
  assert.equal(completed.notifications.length, 1);
  const polledAgain = transitionNotifications(completed.next, [done('job', 'storyboard')]);
  assert.deepEqual(polledAgain.notifications, []);
});

test('[#335-3] a refresh (new baseline) does not replay already completed jobs', () => {
  const freshBaseline = transitionNotifications(new Map(), [done('job', 'storyboard')]);
  assert.deepEqual(freshBaseline.notifications, []);
});

test('[#335-3] a job another tab already announced is skipped via the persisted sent set', () => {
  const sent = new Set(['job']);
  const previous = new Map([['job', 'running']]);
  const result = transitionNotifications(previous, [done('job', 'storyboard')], { sent, baseline: false });
  assert.deepEqual(result.notifications, []);
  assert.equal(result.next.get('job'), 'completed', 'the status is still recorded, so the next poll will not re-fire');
});

test('[#335-3] sent keys persist in localStorage under the contract key, capped and deduped', () => {
  assert.equal(SENT_STORAGE_KEY, 'm2v:stage-notifications:sent');
  assert.equal(ASKED_STORAGE_KEY, 'm2v:stage-notifications:asked');
  const storage = memoryStorage();
  writeSentKeys(['a', 'b'], storage);
  assert.deepEqual(readSentKeys(storage), ['a', 'b']);
  assert.equal(storage.data.get(SENT_STORAGE_KEY), JSON.stringify(['a', 'b']));

  assert.deepEqual(appendSentKey(['a', 'b'], 'b'), ['a', 'b'], 'no duplicate key');
  assert.deepEqual(appendSentKey(['a'], 'b'), ['a', 'b']);

  const many = Array.from({ length: MAX_SENT_KEYS }, (_, index) => `job-${index}`);
  const capped = appendSentKey(many, 'latest');
  assert.equal(capped.length, MAX_SENT_KEYS);
  assert.equal(capped.at(-1), 'latest');
  assert.equal(capped.includes('job-0'), false);

  assert.deepEqual(parseSentKeys('not json'), []);
  assert.deepEqual(parseSentKeys('{"a":1}'), []);
  assert.deepEqual(parseSentKeys('["a",1,null,"b"]'), ['a', 'b']);
  writeSentKeys([], storage);
  assert.deepEqual(readSentKeys(storage), []);
});

// ---------------------------------------------------------------------------
// #335-4 re-execution with a new jobId
// ---------------------------------------------------------------------------

test('[#335-4] a re-run with a new jobId notifies again, while the old jobId stays silent', () => {
  const previous = new Map([['job-old', 'completed']]);
  const result = transitionNotifications(previous, [done('job-old', 'storyboard'), done('job-new', 'storyboard')], { sent: new Set(['job-old']) });
  assert.deepEqual(result.notifications, [{ key: 'job-new', body: '故事板生成已完成' }]);
});

// ---------------------------------------------------------------------------
// #335-5 failures, cancels and running jobs never fire
// ---------------------------------------------------------------------------

test('[#335-5] failed / cancelled / running / queued stages never produce a completion notification', () => {
  for (const status of ['failed', 'cancelled', 'running', 'queued', 'cancelling']) {
    assert.equal(stageNotification(task('job', 'storyboard', status)), null, status);
  }
  const previous = new Map([['a', 'running'], ['b', 'running'], ['c', 'running']]);
  const result = transitionNotifications(previous, [task('a', 'storyboard', 'failed'), task('b', 'tts', 'cancelled'), task('c', 'render', 'running')]);
  assert.deepEqual(result.notifications, []);
  assert.equal(result.next.get('a'), 'failed');
  assert.equal(result.next.get('b'), 'cancelled');
});

// ---------------------------------------------------------------------------
// #335-6 permission handling
// ---------------------------------------------------------------------------

test('[#335-6] permission states are classified and only granted sends', () => {
  assert.equal(permissionState(null), 'unsupported');
  assert.equal(permissionState(undefined), 'unsupported');
  assert.equal(permissionState({ permission: 'granted' }), 'granted');
  assert.equal(permissionState({ permission: 'denied' }), 'denied');
  assert.equal(permissionState({ permission: 'default' }), 'default');
  assert.equal(permissionState({ permission: 'something-else' }), 'unsupported');
  assert.equal(canNotify('granted'), true);
  assert.equal(canNotify('default'), false);
  assert.equal(canNotify('denied'), false);
  assert.equal(canNotify('unsupported'), false);
});

test('[#335-6] the automatic ask happens once; a user click may retry a dismissed prompt', async () => {
  assert.equal(shouldRequestPermission('default', false), true);
  assert.equal(shouldRequestPermission('default', true), false);
  assert.equal(shouldRequestPermission('granted', false), false);
  assert.equal(shouldRequestPermission('denied', false), false);
  assert.equal(shouldRequestPermission('unsupported', false), false);

  const store = { asked: false, get() { return this.asked; }, set() { this.asked = true; } };
  const api = fakeNotificationApi('default', 'granted');
  const first = await requestNotificationPermission(api, store);
  assert.deepEqual(first, { permission: 'granted', requested: true });
  assert.equal(api.calls, 1);
  assert.equal(store.asked, true, 'the guidance is remembered before the prompt resolves');

  const second = await requestNotificationPermission(api, store);
  assert.deepEqual(second, { permission: 'default', requested: false }, 'no second automatic prompt');
  assert.equal(api.calls, 1);

  // The explicit button may retry after the user dismissed the browser prompt.
  const retried = await requestNotificationPermission(api, store, { force: true });
  assert.equal(retried.requested, true);
  assert.equal(api.calls, 2);
});

test('[#335-6] denied never re-requests and shows guidance instead; granted does not request', async () => {
  const deniedApi = fakeNotificationApi('denied');
  const deniedStore = { asked: false, get() { return this.asked; }, set() { this.asked = true; } };
  assert.deepEqual(await requestNotificationPermission(deniedApi, deniedStore), { permission: 'denied', requested: false });
  assert.equal(deniedApi.calls, 0);
  assert.match(notificationGuidance('denied', false) ?? '', /已拒绝/);
  assert.match(notificationGuidance('denied', true) ?? '', /站点设置/);

  const grantedApi = fakeNotificationApi('granted');
  assert.deepEqual(await requestNotificationPermission(grantedApi, deniedStore), { permission: 'granted', requested: false });
  assert.equal(grantedApi.calls, 0);
  assert.equal(notificationGuidance('granted', true), null);

  assert.match(notificationGuidance('unsupported', false) ?? '', /不支持/);
  assert.match(notificationGuidance('default', true) ?? '', /开启桌面通知/);
  assert.equal(notificationGuidance('default', false), null);
});

test('[#335-6] a throwing or unsupported Notification API never breaks the caller', async () => {
  const store = { asked: false, get() { return this.asked; }, set() { this.asked = true; } };
  const throwing = fakeNotificationApi('default', new Error('denied by platform'));
  const result = await requestNotificationPermission(throwing, store);
  assert.deepEqual(result, { permission: 'default', requested: true });

  assert.deepEqual(await requestNotificationPermission(null, store), { permission: 'unsupported', requested: false });
  // Asked flag helpers tolerate a storage that throws.
  assert.equal(readAsked({ getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); } }), false);
  assert.doesNotThrow(() => markAsked({ getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); } }));
});

// ---------------------------------------------------------------------------
// #335-7 background / hidden page catch-up
// ---------------------------------------------------------------------------

test('[#335-7] a resume after a hidden period catches up on every completion, exactly once', () => {
  const beforeHide = transitionNotifications(new Map(), [task('a', 'storyboard', 'running'), task('b', 'tts', 'running')]);
  // No polls while hidden; two jobs finish and a third job starts + finishes too.
  const resume = [done('a', 'storyboard'), done('b', 'tts'), done('c', 'render')];
  const caughtUp = transitionNotifications(beforeHide.next, resume);
  assert.deepEqual(caughtUp.notifications.map(item => item.key), ['a', 'b', 'c']);
  const again = transitionNotifications(caughtUp.next, resume);
  assert.deepEqual(again.notifications, []);
});

test('[#335-7] the shell polls /api/tasks?limit=100 every 5s, no-store, and re-polls on visibility', () => {
  const component = readFileSync(new URL('../src/components/stage-notifications.tsx', import.meta.url), 'utf8');
  assert.match(component, /\/api\/tasks\?limit=100/);
  assert.match(component, /cache: 'no-store'/);
  assert.match(component, /STAGE_NOTIFICATION_POLL_MS/);
  assert.match(component, /setInterval/);
  assert.match(component, /deliverStageNotifications/);
  assert.match(component, /visibilitychange/);
  assert.match(component, /document\.visibilityState === 'visible'/);
  assert.match(component, /new api\(NOTIFICATION_TITLE/);

  const layout = readFileSync(new URL('../src/app/layout.tsx', import.meta.url), 'utf8');
  assert.match(layout, /<StageNotifications \/>/);
});

test('[#335-6] the task center exposes the opt-in entry and asks only from that click', () => {
  const source = readFileSync(new URL('../src/components/task-center.tsx', import.meta.url), 'utf8');
  assert.match(source, /开启桌面通知/);
  // The request lives inside the click handler, not in a mount effect.
  assert.match(source, /const enableNotifications = async \(\) => \{[\s\S]*?requestNotificationPermission\(/);
  assert.match(source, /notificationPermission === 'default'/);
  assert.match(source, /notificationGuidance/);
});

// ---------------------------------------------------------------------------
// #335-8 multiple projects
// ---------------------------------------------------------------------------

test('[#335-8] tasks from different projects are announced independently and not merged', () => {
  const first = [task('a-sb', 'storyboard', 'running', '项目A'), task('b-sb', 'storyboard', 'running', '项目B')];
  const baseline = transitionNotifications(new Map(), first);
  const result = transitionNotifications(baseline.next, [done('a-sb', 'storyboard', '项目A'), done('b-sb', 'storyboard', '项目B')]);
  assert.deepEqual(result.notifications, [
    { key: 'a-sb', body: '故事板生成已完成' },
    { key: 'b-sb', body: '故事板生成已完成' },
  ]);
  assert.equal(new Set(result.notifications.map(item => item.key)).size, 2, 'same stage name in two projects is not deduped by kind');
  // A different project finishing later still notifies.
  const later = transitionNotifications(result.next, [done('a-sb', 'storyboard', '项目A'), done('b-sb', 'storyboard', '项目B'), done('a-render', 'render', '项目A')]);
  assert.deepEqual(later.notifications.map(item => item.key), ['a-render']);
  // The input map is never mutated.
  const previous = new Map<string, string>([['x', 'running']]);
  transitionNotifications(previous, [done('x', 'storyboard')]);
  assert.equal(previous.get('x'), 'running');
  assert.equal(serializeSentKeys(['job']), '["job"]');
});

// ---------------------------------------------------------------------------
// #335-3 cross-tab race: two tabs polling at once must still notify once
// ---------------------------------------------------------------------------

test('[#335-3] two tabs racing with Web Locks deliver exactly one notification', async () => {
  assert.equal(NOTIFICATION_LOCK_NAME, 'm2v:stage-notifications');
  const storage = memoryStorage();
  const locks = serialLockManager();
  const delivered: string[] = [];
  const notifications = [{ key: 'job', body: '故事板生成已完成' }];
  const run = (instanceId: string) => deliverStageNotifications({ notifications, deliver: item => { delivered.push(item.key); }, storage, locks, instanceId, settleMs: 0 });
  const [a, b] = await Promise.all([run('tab-a'), run('tab-b')]);
  assert.equal(locks.requests, 2, 'both tabs enter the exclusive lock');
  assert.deepEqual(delivered, ['job'], 'the lock winner sends, the second tab re-reads the sent set inside the lock');
  assert.deepEqual([...a.delivered, ...b.delivered], ['job']);
  assert.deepEqual([...a.skipped, ...b.skipped], ['job']);
  assert.deepEqual(readSentKeys(storage), ['job']);
});

test('[#335-3] without Web Locks the localStorage claim still elects exactly one tab', async () => {
  const storage = memoryStorage();
  const delivered: string[] = [];
  const notifications = [{ key: 'job', body: '场景语音生成已完成' }];
  const run = (instanceId: string) => deliverStageNotifications({ notifications, deliver: item => { delivered.push(item.key); }, storage, locks: null, instanceId, settleMs: 0 });
  const [a, b] = await Promise.all([run('tab-a'), run('tab-b')]);
  assert.deepEqual(delivered, ['job'], 'the claim winner sends, the loser skips after the settle window');
  assert.deepEqual([...a.delivered, ...b.delivered], ['job']);
  assert.deepEqual([...a.skipped, ...b.skipped], ['job']);
  assert.deepEqual(readSentKeys(storage), ['job']);
  assert.equal(storage.data.has(`${CLAIM_KEY_PREFIX}job`), false, 'the claim key is cleaned up after delivery');
});

test('[#335-3] concurrent tabs announcing different jobs each deliver their own', async () => {
  const storage = memoryStorage();
  const delivered: string[] = [];
  const run = (key: string, instanceId: string) => deliverStageNotifications({ notifications: [{ key, body: `${key}已完成` }], deliver: item => { delivered.push(item.key); }, storage, locks: null, instanceId, settleMs: 0 });
  await Promise.all([run('job-a', 'tab-a'), run('job-b', 'tab-b')]);
  assert.deepEqual(delivered.sort(), ['job-a', 'job-b']);
  assert.deepEqual(readSentKeys(storage).sort(), ['job-a', 'job-b']);
});

test('[#335-3] an already announced job is skipped before deliver is called', async () => {
  const storage = memoryStorage({ [SENT_STORAGE_KEY]: JSON.stringify(['job']) });
  let calls = 0;
  const result = await deliverStageNotifications({ notifications: [{ key: 'job', body: '视频渲染已完成' }], deliver: () => { calls += 1; }, storage, locks: null, settleMs: 0 });
  assert.equal(calls, 0);
  assert.deepEqual(result.skipped, ['job']);
  assert.deepEqual(result.delivered, []);
});

test('[#335-3] a broken Web Locks manager falls back to the claim path', async () => {
  const storage = memoryStorage();
  const delivered: string[] = [];
  const locks: LockManagerLike = { request: () => Promise.reject(new Error('locks unavailable')) };
  const result = await deliverStageNotifications({ notifications: [{ key: 'job', body: '视频渲染已完成' }], deliver: item => { delivered.push(item.key); }, storage, locks, instanceId: 'tab', settleMs: 0 });
  assert.deepEqual(delivered, ['job']);
  assert.deepEqual(result.delivered, ['job']);
});

test('[#335-3] a blocked notification is counted as skipped and not marked sent', async () => {
  const storage = memoryStorage();
  const result = await deliverStageNotifications({ notifications: [{ key: 'job', body: 'x' }], deliver: () => { throw new Error('blocked by the browser'); }, storage, locks: null, instanceId: 'tab', settleMs: 0 });
  assert.deepEqual(result.delivered, []);
  assert.deepEqual(result.skipped, ['job']);
  assert.deepEqual(readSentKeys(storage), []);
});

// ─────────────────────────── #369 排查提示 ───────────────────────────

test('[#369] granted 状态给出系统侧排查：通知开关、勿扰/专注助手、站点权限、通知中心', () => {
  const entries = notificationTroubleshooting('granted');
  assert.ok(entries.length >= 4, `granted 至少 4 条排查步骤，实际 ${entries.length}`);
  const text = entries.map(entry => `${entry.title} ${entry.detail}`).join('\n');
  assert.match(text, /设置 → 系统 → 通知/, '含 Windows 通知设置路径（Win11/Win10 写法兼容）');
  assert.match(text, /勿扰|焦点助手/, '含勿扰/专注助手定位');
  assert.match(text, /Edge.*Chrome|Chrome.*Edge|锁形图标|站点/i, '含浏览器站点设置路径');
  assert.match(text, /通知中心|Win\+N/, '含“进了通知中心没弹横幅”的核对方法');
  for (const entry of entries) {
    assert.ok(entry.title.trim() && entry.detail.trim(), '每条步骤都要有标题与可操作细节');
  }
});

test('[#369] denied 状态给出浏览器侧恢复步骤；default/unsupported 不给排查（走授权按钮或 guidance）', () => {
  const denied = notificationTroubleshooting('denied');
  assert.ok(denied.length >= 1);
  const deniedText = denied.map(entry => `${entry.title} ${entry.detail}`).join('\n');
  assert.match(deniedText, /站点|网站设置/, 'denied 先指引浏览器站点设置');
  assert.match(deniedText, /刷新/, '恢复动作要写明刷新');

  assert.deepEqual(notificationTroubleshooting('default'), [], 'default 走「开启桌面通知」按钮');
  assert.deepEqual(notificationTroubleshooting('unsupported'), [], 'unsupported 由 guidance 说明，不给无效步骤');
});

test('[#369] 排查文案不承诺绕过系统限制、不误导为“通知坏了”', () => {
  const all = [...notificationTroubleshooting('granted'), ...notificationTroubleshooting('denied')].map(entry => `${entry.title} ${entry.detail}`).join('\n');
  assert.ok(!/绕过|破解|强制弹出/.test(all), '不得承诺绕过系统勿扰');
  assert.ok(!/任务失败|通知坏了/.test(all), '不得暗示任务受影响');
  assert.match(all, /任务/, '应说明任务本身不受影响或给出验证方式');
});
