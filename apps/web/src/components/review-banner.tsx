'use client';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  REVIEW_KIND_LABELS,
  canReviewAction,
  parseReviewState,
  reviewActionMessage,
  reviewBannerText,
  reviewErrorMessage,
  reviewBlockedReason,
  type ReviewAction,
  type ReviewState,
} from '@/lib/review-state';

type Props = {
  projectId: string;
  /** 测试注入的 mock 接口；缺省用页面 fetch（后端未落盘时 404 → 不渲染，不报错）。 */
  fetchImpl?: typeof fetch;
  /** 审核动作成功后的回调（父组件刷新任务/项目状态）。 */
  onReviewed?: () => void;
};

/**
 * #342 项目页待审横幅：查看 / 批准 / 拒绝 / 改后继续。
 * 状态机全部走 `@/lib/review-state`（与 MCP 工具同一套规则）：只有 awaiting 可操作，
 * 重复批准/绕过在动作侧就被 `canReviewAction` 挡住，后端 409 原样展示。
 */
export function ReviewBanner({ projectId, fetchImpl, onReviewed }: Props) {
  // null = 尚未取到状态（加载中或接口不存在）→ 不渲染，避免闪现假横幅。
  const [state, setState] = useState<ReviewState | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  // fetchImpl 用 ref 捕获，避免父组件内联函数导致重复拉取。
  const fetchRef = useRef(fetchImpl);
  fetchRef.current = fetchImpl;
  const call: typeof fetch = (...args) => (fetchRef.current ?? fetch)(...args);

  const load = useCallback(async () => {
    try {
      const response = await call(`/api/projects/${projectId}/review`, { cache: 'no-store' });
      // 旧后端无此接口（404）或读取失败：按无待审处理，不报错打扰用户。
      setState(response.ok ? parseReviewState(await response.json().catch(() => null)) : { status: 'none' });
    } catch {
      setState({ status: 'none' });
    }
  }, [projectId]);

  useEffect(() => {
    setState(null); // 切项目时先清空，避免闪现上一项目的横幅
    void load();
    // #342 门可能在页面开着时才打开（点生成/渲染/交付被 409 review_pending 拦下）：
    // 5s 轮询 + 回窗刷新，横幅无需手动刷新页面即可出现/消失（与任务轮询同节奏）。
    const timer = window.setInterval(() => { void load(); }, 5_000);
    const onFocus = () => { void load(); };
    window.addEventListener('focus', onFocus);
    return () => { window.clearInterval(timer); window.removeEventListener('focus', onFocus); };
  }, [load]);

  async function act(action: ReviewAction) {
    if (busy) return;
    if (!state || !canReviewAction(state, action)) {
      // 重复批准/绕过在动作侧就被状态机挡住（后端 409 是第二道）。
      setError(state ? reviewBlockedReason(state) : '当前没有待审核的节点');
      return;
    }
    setBusy(true); setError(''); setMessage('');
    try {
      const response = await call(`/api/projects/${projectId}/review`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action }),
      });
      const body = await response.json().catch(() => ({})) as Record<string, unknown>;
      if (!response.ok) throw new Error(reviewErrorMessage(body));
      setMessage(reviewActionMessage(action));
      onReviewed?.();
      await load();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '审核操作失败');
    } finally {
      setBusy(false);
    }
  }

  const bannerText = state ? reviewBannerText(state) : null;
  return (
    <>
      {state && bannerText && (
        <section className="settings-card review-banner" role="status" aria-live="polite">
          <b>⏳ {bannerText}</b>
          {expanded && (
            <p className="hint">
              节点：{state.kind ? REVIEW_KIND_LABELS[state.kind] : '未知节点'} · 提交时间：{state.requestedAt ?? '—'}
              {state.reason ? ` · 原因：${state.reason}` : ''}
              {state.record ? ` · 上次操作：${state.record.action}（${state.record.at}）` : ''}
            </p>
          )}
          <div className="v11-row">
            <button type="button" className="button subtle" disabled={busy} onClick={() => setExpanded(current => !current)}>
              {expanded ? '收起' : '查看'}
            </button>
            <button type="button" className="button primary" disabled={busy || !canReviewAction(state, 'approve')} onClick={() => void act('approve')}>批准</button>
            <button type="button" className="button danger" disabled={busy || !canReviewAction(state, 'reject')} onClick={() => void act('reject')}>拒绝</button>
            <button type="button" className="button subtle" disabled={busy || !canReviewAction(state, 'modify')} onClick={() => void act('modify')}>改后继续</button>
          </div>
          <p className="hint">批准前任务不会越过该节点继续；拒绝会停止任务链，修改后可重新提交。</p>
        </section>
      )}
      {message && <p className="settings-success" role="status">{message}</p>}
      {error && <p className="error-box" role="alert">{error}</p>}
    </>
  );
}
