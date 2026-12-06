/**
 * #342 协同审核节点（前端状态机，纯函数）。
 *
 * 契约：任务链在节点前挂起 `awaiting_human_review(kind)`；只有 awaiting 可执行
 * 批准/拒绝/修改并继续；重复批准、绕过审核一律拒绝（后端 409，前端动作侧同样挡住）；
 * kind 四值：文案/分镜/素材/成片。MCP 工具与页面消费同一状态机。
 */

export const REVIEW_KINDS = ['script', 'storyboard', 'assets', 'final'] as const;
export type ReviewKind = (typeof REVIEW_KINDS)[number];

export const REVIEW_KIND_LABELS: Record<ReviewKind, string> = {
  script: '文案',
  storyboard: '分镜',
  assets: '素材',
  final: '成片',
};

export type ReviewStatus = 'none' | 'awaiting' | 'approved' | 'rejected';
export type ReviewAction = 'approve' | 'reject' | 'modify';

export type ReviewState = {
  status: ReviewStatus;
  kind?: ReviewKind;
  requestedAt?: string;
  reason?: string;
  record?: { action: ReviewAction; at: string; note?: string };
};

export const NONE_STATE: ReviewState = { status: 'none' };

export function isReviewKind(value: unknown): value is ReviewKind {
  return typeof value === 'string' && (REVIEW_KINDS as readonly string[]).includes(value);
}

export function isReviewStatus(value: unknown): value is ReviewStatus {
  return value === 'none' || value === 'awaiting' || value === 'approved' || value === 'rejected';
}

export function isReviewAction(value: unknown): value is ReviewAction {
  return value === 'approve' || value === 'reject' || value === 'modify';
}

/**
 * 防御性解析后端状态：未知状态按 none（不渲染横幅）；awaiting 但 kind 非法时
 * **保留 awaiting**（宁可显示通用文案也不吞掉真实待审态——吞掉就等于绕过）。
 */
export function parseReviewState(payload: unknown): ReviewState {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return { ...NONE_STATE };
  const raw = payload as Record<string, unknown>;
  if (!isReviewStatus(raw.status)) return { ...NONE_STATE };
  const state: ReviewState = { status: raw.status };
  if (isReviewKind(raw.kind)) state.kind = raw.kind;
  if (typeof raw.requestedAt === 'string') state.requestedAt = raw.requestedAt;
  if (typeof raw.reason === 'string') state.reason = raw.reason;
  if (raw.record && typeof raw.record === 'object' && !Array.isArray(raw.record)) {
    const record = raw.record as Record<string, unknown>;
    if (isReviewAction(record.action) && typeof record.at === 'string') {
      state.record = { action: record.action, at: record.at, ...(typeof record.note === 'string' ? { note: record.note } : {}) };
    }
  }
  return state;
}

/**
 * 动作是否可执行：只有 awaiting 允许三动作；其余状态（含 none）一律拒绝——
 * 这就是「重复批准/绕过被拒」在前端的同一状态机表达。
 */
export function canReviewAction(state: ReviewState, action: ReviewAction): boolean {
  if (!isReviewAction(action)) return false;
  return state.status === 'awaiting';
}

/** 被挡住时的可读原因（后端 409 文案优先，这里兜底）。 */
export function reviewBlockedReason(state: ReviewState): string {
  switch (state.status) {
    case 'awaiting': return '';
    case 'approved': return '该节点已批准，无需重复操作';
    case 'rejected': return '该节点已被拒绝，任务已停止；需按拒绝意见修改后重新提交审核';
    default: return '当前没有待审核的节点';
  }
}

/** 待审横幅文案；非 awaiting 返回 null（不渲染）。kind 缺失时用通用词，不吞状态。 */
export function reviewBannerText(state: ReviewState): string | null {
  if (state.status !== 'awaiting') return null;
  const label = state.kind ? REVIEW_KIND_LABELS[state.kind] : '任务';
  return `待人工审核：${label}节点已挂起，批准后任务才会继续执行`;
}

/** 动作成功后的提示（后端成功后前端刷 GET 前的即时反馈）。 */
export function reviewActionMessage(action: ReviewAction): string {
  switch (action) {
    case 'approve': return '已批准，任务继续执行';
    case 'reject': return '已拒绝，任务已停止';
    default: return '已记录修改，任务继续执行';
  }
}

/** 后端 409 错误映射：重复批准/非待审态原样可读，未知 code 透传 error。 */
export function reviewErrorMessage(body: Record<string, unknown>): string {
  if (typeof body.error === 'string' && body.error) return body.error;
  if (body.code === 'already_reviewed') return '该节点已批准，无需重复操作';
  if (body.code === 'not_awaiting') return '该节点当前不在待审核状态，操作被拒绝';
  return '审核操作失败';
}
