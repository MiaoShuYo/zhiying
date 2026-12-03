/**
 * V1.9.2 #335: stage-completion desktop notifications.
 *
 * Everything here is a pure function (or a dependency-injected helper) so the
 * completion/ dedupe / permission rules can be unit tested in node:test without
 * a browser. `components/stage-notifications.tsx` owns the polling + Notification
 * side effects.
 */

export type StageTask = { id: string; kind: string; status: string; stage: string; projectName?: string };

/** Job kind -> the stage name shown in the notification body. */
export const STAGE_NOTIFICATION_LABELS: Record<string, string> = {
  storyboard: '故事板生成',
  tts: '场景语音生成',
  render: '视频渲染',
};

export const NOTIFICATION_TITLE = '知影';
export const COMPLETED_STATUS = 'completed';
export const STAGE_NOTIFICATION_POLL_MS = 5_000;
export const MAX_SENT_KEYS = 200;
/** localStorage keys are part of the contract (#335 §2.3). */
export const SENT_STORAGE_KEY = 'm2v:stage-notifications:sent';
export const ASKED_STORAGE_KEY = 'm2v:stage-notifications:asked';

export type StageNotification = { key: string; title: typeof NOTIFICATION_TITLE; body: string };

export type TransitionOptions = { sent?: ReadonlySet<string>; baseline?: boolean };

export type TransitionResult = {
  /** One entry per stage execution that just finished and has not been announced. */
  notifications: { key: string; body: string }[];
  /** jobId -> last observed status, to be passed back into the next poll. */
  next: Map<string, string>;
};

const EMPTY_SENT: ReadonlySet<string> = new Set<string>();

/**
 * A single task's completion notification, or null when the task is not a
 * finished stage we announce (failed / cancelled / running / unknown kind).
 */
export function stageNotification(task: StageTask): StageNotification | null {
  if (task.status !== COMPLETED_STATUS) return null;
  const label = STAGE_NOTIFICATION_LABELS[task.kind];
  if (!label) return null;
  return { key: task.id, title: NOTIFICATION_TITLE, body: `${label}已完成` };
}

/**
 * Diff two task snapshots: return the notifications for stage executions that
 * became completed since the previous poll.
 *
 * - The first snapshot is a baseline: historical completed jobs are recorded,
 *   never announced (contract §2.3).
 * - A new jobId that already shows completed (e.g. the page was hidden while the
 *   job ran) is announced on the first snapshot that sees it, so background
 *   catch-up is not lost.
 * - `sent` suppresses jobs another tab already announced; `key` is the jobId so
 *   a re-run (new jobId) can notify again.
 * - The input map is never mutated.
 */
export function transitionNotifications(previous: ReadonlyMap<string, string>, tasks: readonly StageTask[], options: TransitionOptions = {}): TransitionResult {
  const sent = options.sent ?? EMPTY_SENT;
  const baseline = options.baseline ?? previous.size === 0;
  const next = new Map<string, string>(previous);
  const notifications: { key: string; body: string }[] = [];
  const seen = new Set<string>();
  for (const task of tasks) {
    const before = previous.get(task.id);
    next.set(task.id, task.status);
    if (baseline) continue;
    const notification = stageNotification(task);
    if (!notification) continue;
    if (before === COMPLETED_STATUS) continue;
    if (sent.has(notification.key) || seen.has(notification.key)) continue;
    seen.add(notification.key);
    notifications.push({ key: notification.key, body: notification.body });
  }
  return { notifications, next };
}

// ---------------------------------------------------------------------------
// Permission handling
// ---------------------------------------------------------------------------

export type PermissionState = 'default' | 'granted' | 'denied' | 'unsupported';

export type NotificationPermissionApi = { permission: string; requestPermission(): Promise<string> };

export type AskedStore = { get(): boolean; set(): void };

/** The localStorage subset we need, so tests can inject a fake. */
export type NotificationStorage = { getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem?(key: string): void };

/** localStorage when available; null during SSR and in storage-disabled browsers. */
export function browserStorage(): NotificationStorage | null {
  try {
    if (typeof window === 'undefined') return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

export function permissionState(api: { permission?: string } | null | undefined): PermissionState {
  if (!api) return 'unsupported';
  const permission = api.permission;
  if (permission === 'granted' || permission === 'denied' || permission === 'default') return permission;
  return 'unsupported';
}

export function canNotify(permission: PermissionState): boolean {
  return permission === 'granted';
}

/**
 * Whether the app may ask for permission on its own. Only `default` and only
 * before the user has been guided once: repeated prompts are exactly what the
 * issue forbids. A user click always goes through `requestNotificationPermission`.
 */
export function shouldRequestPermission(permission: PermissionState, asked: boolean): boolean {
  return permission === 'default' && !asked;
}

/** Guidance shown in the task center; null when there is nothing to explain. */
export function notificationGuidance(permission: PermissionState, asked: boolean): string | null {
  if (permission === 'unsupported') return '当前浏览器不支持桌面通知；任务完成后仍可在任务中心查看结果。';
  if (permission === 'denied') return '浏览器已拒绝桌面通知。可在浏览器站点设置中允许后刷新页面，任务与进度不受影响。';
  if (permission === 'default' && asked) return '桌面通知尚未授权。点击「开启桌面通知」再试一次即可，浏览器只会在点击后询问。';
  return null;
}

// ---------------------------------------------------------------------------
// #369: 排查步骤（真机收不到通知时的用户可读指引）
// ---------------------------------------------------------------------------

export type TroubleshootingEntry = { title: string; detail: string };

/**
 * 「已授权但收不到」与「被拒绝」两种状态下的排查步骤：先系统侧（真机最常见原因——
 * Windows 通知总开关/勿扰），再浏览器站点设置。`default` 不需要排查（走授权按钮），
 * `unsupported` 直接由 guidance 说明。路径按 Win10/11 通用写法，执行者按实际系统版本对照矩阵 F 组验证。
 */
export function notificationTroubleshooting(permission: PermissionState): TroubleshootingEntry[] {
  if (permission === 'unsupported' || permission === 'default') return [];
  const browserSteps: TroubleshootingEntry = {
    title: '浏览器站点通知权限',
    detail: 'Edge：地址栏右侧图标 → 「允许」，或 设置 → Cookie 和网站权限 → 通知；Chrome：地址栏锁形图标 → 网站设置 → 通知。确认本站点不是「阻止」，改完刷新页面。',
  };
  if (permission === 'denied') {
    return [
      browserSteps,
      {
        title: '重新发起授权',
        detail: '若浏览器里已改为「允许」仍不行，清除本站点数据（浏览器设置 → 隐私 → 网站数据）后刷新，任务中心会重新出现「开启桌面通知」按钮。',
      },
    ];
  }
  return [
    {
      title: 'Windows 系统通知开关',
      detail: 'Windows 11：设置 → 系统 → 通知；Windows 10：设置 → 系统 → 通知和操作。确认总开关为「开」，并在下方应用列表里允许当前浏览器（或知影）。',
    },
    {
      title: '勿扰 / 专注助手',
      detail: 'Windows 11：设置 → 系统 → 通知 → 勿扰；Windows 10：设置 → 系统 → 焦点助手。勿扰开启时通知只会进通知中心不弹横幅——关闭勿扰，或把允许优先级列表加入浏览器后重试。',
    },
    browserSteps,
    {
      title: '确认没有被系统「静音」',
      detail: '任务完成后打开 Windows 通知中心（Win+N）查看通知是否只是进了列表未弹横幅；若列表里也没有，按前两步检查开关后重新完成一个任务验证。',
    },
  ];
}

export function readAsked(storage: NotificationStorage | null = browserStorage()): boolean {
  try {
    return storage?.getItem(ASKED_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function markAsked(storage: NotificationStorage | null = browserStorage()): void {
  try {
    storage?.setItem(ASKED_STORAGE_KEY, '1');
  } catch {
    /* A storage failure must not break the button flow. */
  }
}

/**
 * Request permission only on a user gesture (or the one allowed automatic ask).
 * `force` is used by the explicit "开启桌面通知" click, so a dismissed prompt can
 * be retried; `denied` and `unsupported` never re-request.
 */
export async function requestNotificationPermission(
  api: NotificationPermissionApi | null | undefined,
  store: AskedStore = { get: () => readAsked(), set: () => markAsked() },
  options: { force?: boolean } = {},
): Promise<{ permission: PermissionState; requested: boolean }> {
  const current = permissionState(api);
  if (!api || current === 'unsupported') return { permission: 'unsupported', requested: false };
  if (current !== 'default') return { permission: current, requested: false };
  const asked = safeGet(store);
  if (!options.force && !shouldRequestPermission(current, asked)) return { permission: current, requested: false };
  // Remember the guidance before awaiting: the prompt may resolve later or never.
  safeSet(store);
  try {
    const next = await api.requestPermission();
    return { permission: permissionState({ permission: next }), requested: true };
  } catch {
    return { permission: current, requested: true };
  }
}

function safeGet(store: AskedStore): boolean {
  try {
    return store.get();
  } catch {
    return false;
  }
}

function safeSet(store: AskedStore): void {
  try {
    store.set();
  } catch {
    /* Guidance memory is best effort. */
  }
}

// ---------------------------------------------------------------------------
// Persisted "already announced" keys
// ---------------------------------------------------------------------------

/** Parse the persisted array defensively: corrupted/foreign JSON means "nothing sent". */
export function parseSentKeys(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((value): value is string => typeof value === 'string' && value.length > 0);
  } catch {
    return [];
  }
}

export function readSentKeys(storage: NotificationStorage | null = browserStorage()): string[] {
  try {
    return parseSentKeys(storage?.getItem(SENT_STORAGE_KEY) ?? null);
  } catch {
    return [];
  }
}

/** Append a key, keep the most recent `max` entries newest-last, no duplicates. */
export function appendSentKey(keys: readonly string[], key: string, max: number = MAX_SENT_KEYS): string[] {
  const next = keys.filter(existing => existing !== key);
  next.push(key);
  return next.length > max ? next.slice(next.length - max) : next;
}

export function serializeSentKeys(keys: readonly string[]): string {
  return JSON.stringify(keys);
}

export function writeSentKeys(keys: readonly string[], storage: NotificationStorage | null = browserStorage()): void {
  try {
    storage?.setItem(SENT_STORAGE_KEY, serializeSentKeys(keys));
  } catch {
    /* Storage failures only cost cross-refresh dedupe, never the notification. */
  }
}

// ---------------------------------------------------------------------------
// Cross-tab delivery (#335-3 race fix)
// ---------------------------------------------------------------------------
//
// Two tabs polling at once both see the same transition to `completed`. The
// sent-set read/check/write is not atomic across tabs, so the winner is elected
// before anything is shown:
//   1. Web Locks (all current browsers): one tab at a time re-reads the sent set,
//      sends, and writes back inside the exclusive lock.
//   2. No Web Locks: a per-job localStorage claim key written with a token and
//      re-read after a short settle window; the tab that still owns the claim
//      sends, the other skips. Best effort by nature, but the settle window plus
//      the final sent-set re-read makes a duplicate race practically impossible.

export const NOTIFICATION_LOCK_NAME = 'm2v:stage-notifications';
export const CLAIM_KEY_PREFIX = 'm2v:stage-notifications:claim:';
export const CLAIM_SETTLE_MS = 40;

/** The subset of `navigator.locks` we use; injectable for tests. */
export type LockManagerLike = {
  request<T>(name: string, options: { mode: 'exclusive' }, callback: () => Promise<T> | T): Promise<T>;
};

export type DeliverOptions = {
  notifications: readonly { key: string; body: string }[];
  deliver: (item: { key: string; body: string }) => void;
  storage?: NotificationStorage | null;
  locks?: LockManagerLike | null;
  /** Distinguishes tabs in the no-Web-Locks claim; defaults to a random id. */
  instanceId?: string;
  /** How long a claim must survive before it is trusted (tests pass 0). */
  settleMs?: number;
};

export type DeliverResult = { delivered: string[]; skipped: string[] };

/**
 * Show each notification at most once across tabs. `deliver` may throw (blocked
 * by the OS/browser); that counts as not delivered and never throws out.
 */
export async function deliverStageNotifications(options: DeliverOptions): Promise<DeliverResult> {
  const storage = options.storage ?? browserStorage();
  const instanceId = options.instanceId ?? `tab-${Math.random().toString(36).slice(2)}`;
  const settleMs = options.settleMs ?? CLAIM_SETTLE_MS;
  const delivered: string[] = [];
  const skipped: string[] = [];

  const deliverOne = (item: { key: string; body: string }) => {
    // Re-read inside the critical section: the other tab may have written since.
    if (readSentKeys(storage).includes(item.key)) {
      skipped.push(item.key);
      return;
    }
    try {
      options.deliver(item);
    } catch {
      skipped.push(item.key);
      return;
    }
    writeSentKeys(appendSentKey(readSentKeys(storage), item.key), storage);
    delivered.push(item.key);
  };

  if (options.locks) {
    try {
      await options.locks.request(NOTIFICATION_LOCK_NAME, { mode: 'exclusive' }, async () => {
        for (const item of options.notifications) deliverOne(item);
      });
      return { delivered, skipped };
    } catch {
      // A broken lock manager must not cost the notification: fall back to a claim.
    }
  }

  for (const item of options.notifications) {
    await deliverWithClaim(item, { storage, instanceId, settleMs, deliver: options.deliver, delivered, skipped });
  }
  return { delivered, skipped };
}

async function deliverWithClaim(
  item: { key: string; body: string },
  context: {
    storage: NotificationStorage | null;
    instanceId: string;
    settleMs: number;
    deliver: (item: { key: string; body: string }) => void;
    delivered: string[];
    skipped: string[];
  },
): Promise<void> {
  const { storage, instanceId, settleMs, deliver, delivered, skipped } = context;
  if (readSentKeys(storage).includes(item.key)) {
    skipped.push(item.key);
    return;
  }
  const claimKey = `${CLAIM_KEY_PREFIX}${item.key}`;
  const token = `${instanceId}:${Math.random().toString(36).slice(2)}`;
  try {
    storage?.setItem(claimKey, token);
  } catch {
    /* No storage: a single tab can still deliver; cross-tab dedupe is impossible. */
  }
  await delay(settleMs);
  const owner = readClaim(storage, claimKey);
  if (owner !== null && owner !== token) {
    skipped.push(item.key); // Another tab claimed it during the settle window.
    return;
  }
  if (readSentKeys(storage).includes(item.key)) {
    skipped.push(item.key); // The other tab already finished sending.
    return;
  }
  try {
    deliver(item);
  } catch {
    skipped.push(item.key);
    return;
  }
  writeSentKeys(appendSentKey(readSentKeys(storage), item.key), storage);
  try {
    storage?.removeItem?.(claimKey);
  } catch {
    /* A leaked claim key only costs one stale localStorage entry. */
  }
  delivered.push(item.key);
}

function readClaim(storage: NotificationStorage | null, key: string): string | null {
  try {
    return storage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => { setTimeout(resolve, ms); });
}
