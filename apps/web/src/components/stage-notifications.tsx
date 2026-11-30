'use client';

/**
 * V1.9.2 #335: watches the task list and raises one desktop notification per
 * finished stage execution.
 *
 * Deliberately tiny: it renders nothing, owns the 5s poll, the baseline on first
 * load, the localStorage dedupe set and the Notification API call. All decision
 * logic lives in `@/lib/stage-notifications` so it can be unit tested.
 */

import { useEffect, useRef } from 'react';
import {
  COMPLETED_STATUS,
  MAX_SENT_KEYS,
  NOTIFICATION_TITLE,
  STAGE_NOTIFICATION_POLL_MS,
  appendSentKey,
  browserStorage,
  canNotify,
  deliverStageNotifications,
  permissionState,
  readSentKeys,
  transitionNotifications,
  writeSentKeys,
  type LockManagerLike,
  type StageTask,
} from '@/lib/stage-notifications';

const TASKS_URL = '/api/tasks?limit=100';
const NOTIFICATION_ICON = '/brand/zhiying-icon.svg';
/** Identifies this tab in the no-Web-Locks claim-key path. */
const INSTANCE_ID = `tab-${Math.random().toString(36).slice(2)}`;

export function StageNotifications() {
  const previous = useRef<Map<string, string>>(new Map());
  const sent = useRef<string[]>([]);
  const seeded = useRef(false);
  const busy = useRef(false);

  useEffect(() => {
    const storage = browserStorage();
    sent.current = readSentKeys(storage);
    let stopped = false;

    async function announce(notifications: { key: string; body: string }[], known: Set<string>) {
      const api = typeof window === 'undefined' ? null : window.Notification;
      if (!api || !canNotify(permissionState(api))) return;
      // Web Locks serialises tabs; without it the claim-key path still elects one.
      const locks = typeof navigator === 'undefined' ? null : (navigator as unknown as { locks?: LockManagerLike }).locks ?? null;
      const result = await deliverStageNotifications({
        notifications,
        storage,
        locks,
        instanceId: INSTANCE_ID,
        deliver: item => {
          new api(NOTIFICATION_TITLE, { body: item.body, tag: item.key, icon: NOTIFICATION_ICON });
        },
      });
      for (const key of result.delivered) {
        sent.current = appendSentKey(sent.current, key);
        known.add(key);
      }
    }

    async function poll() {
      if (busy.current || stopped) return;
      busy.current = true;
      try {
        const response = await fetch(TASKS_URL, { cache: 'no-store' });
        if (!response.ok) return;
        const payload = await response.json() as { tasks?: unknown };
        if (stopped) return;
        const tasks = Array.isArray(payload.tasks) ? payload.tasks.filter(isStageTask) : [];
        // Another tab may have announced a job since our last poll (or since mount).
        const known = new Set<string>([...sent.current, ...readSentKeys(storage)]);
        const baseline = !seeded.current;
        const { notifications, next } = transitionNotifications(previous.current, tasks, { sent: known, baseline });
        previous.current = next;
        seeded.current = true;
        if (baseline) {
          // "首次加载只建立基线": record what already finished as announced, never replay it.
          // Merge with what other tabs wrote since mount before persisting.
          const merged = new Set<string>([...readSentKeys(storage), ...sent.current]);
          for (const [jobId, status] of next) if (status === COMPLETED_STATUS) merged.add(jobId);
          sent.current = [...merged].slice(-MAX_SENT_KEYS);
          writeSentKeys(sent.current, storage);
          return;
        }
        if (!notifications.length) return;
        await announce(notifications, known);
      } catch {
        /* Polling failures never affect the page; the next tick retries. */
      } finally {
        busy.current = false;
      }
    }

    const timer = window.setInterval(() => void poll(), STAGE_NOTIFICATION_POLL_MS);
    // A hidden tab throttles timers; poll once more as soon as it becomes visible.
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') void poll();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    void poll();
    return () => {
      stopped = true;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, []);

  return null;
}

function isStageTask(value: unknown): value is StageTask {
  if (!value || typeof value !== 'object') return false;
  const task = value as Record<string, unknown>;
  return typeof task.id === 'string' && typeof task.kind === 'string' && typeof task.status === 'string' && typeof task.stage === 'string';
}
