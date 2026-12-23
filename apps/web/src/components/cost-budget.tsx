'use client';
/**
 * #347 项目「成本与预算」区块（V1.9.5，挂 /settings 页）。
 *
 * 分层：本文件只做取数/状态编排与展示；三态金额规则、超限与确认按钮判定
 * 全在 src/lib/cost-budget.ts（纯函数，单测覆盖）。
 *
 * 对接四条 API（James 契约候选，路径以拆解文档为准）：
 *   GET    /api/projects/:id/costs/summary
 *   GET    /api/projects/:id/costs/calls?page=&stage=
 *   PUT    /api/projects/:id/budget
 *   POST   /api/projects/:id/budget/confirm
 * 后端未就绪（404/网络错）时回落 lib 内 mock 夹具并亮「Mock」徽标——绝不把缺后端伪装成 0 消耗。
 */
import { useEffect, useState } from 'react';
import {
  MOCK_CALLS,
  MOCK_SUMMARY,
  budgetNotice,
  budgetRatio,
  canConfirmContinue,
  filterByStage,
  formatCostCell,
  formatStageAmount,
  formatStageUnknown,
  isOverLimit,
  knownSpend,
  stageLabel,
  stageOptions,
  validateBudgetLimit,
  type BudgetState,
  type BudgetStrategy,
  type CostCallRow,
  type CostCallsPage,
  type CostSummary,
} from '../lib/cost-budget';

const summaryPath = (id: string) => `/api/projects/${encodeURIComponent(id)}/costs/summary`;
const callsPath = (id: string, page: number, stage: string) =>
  `/api/projects/${encodeURIComponent(id)}/costs/calls?page=${page}${stage && stage !== 'all' ? `&stage=${encodeURIComponent(stage)}` : ''}`;
const budgetPath = (id: string) => `/api/projects/${encodeURIComponent(id)}/budget`;
const confirmPath = (id: string) => `/api/projects/${encodeURIComponent(id)}/budget/confirm`;

async function loadSummary(id: string): Promise<{ data: CostSummary; mock: boolean }> {
  try {
    const response = await fetch(summaryPath(id), { cache: 'no-store' });
    if (response.ok) return { data: await response.json() as CostSummary, mock: false };
  } catch { /* 后端未就绪，走 mock */ }
  return { data: MOCK_SUMMARY, mock: true };
}

async function loadCalls(id: string, page: number, stage: string): Promise<{ data: CostCallsPage; mock: boolean }> {
  try {
    const response = await fetch(callsPath(id, page, stage), { cache: 'no-store' });
    if (response.ok) return { data: await response.json() as CostCallsPage, mock: false };
  } catch { /* 后端未就绪，走 mock */ }
  return { data: MOCK_CALLS, mock: true };
}

/** 时间列固定 `YYYY-MM-DD HH:mm` 切片，避免依赖运行环境 locale 导致断言漂移。 */
const formatAt = (iso: string): string => iso.replace('T', ' ').slice(0, 16);

// ---------------------------------------------------------------------------
// 可测纯子组件：props 全量给数据，renderToStaticMarkup 直接断言。
// ---------------------------------------------------------------------------

/** 三态进度条：条内只放已知金额（actual/estimated 分段），未知只以笔数 chip 提示，绝不进条。 */
export function CostMeter({ summary }: { summary: CostSummary }) {
  const ratio = budgetRatio(summary);
  const known = knownSpend(summary);
  const limit = summary.budget.limit;
  const actualPct = ratio === null ? 0 : Math.min(100, (summary.actual / (limit ?? 1)) * 100);
  const estimatedPct = ratio === null ? 0 : Math.min(100 - actualPct, (summary.estimated / (limit ?? 1)) * 100);
  const over = isOverLimit(summary);
  return (
    <div className="cost-meter">
      <div className={`cost-meter-track${over ? ' over' : ''}`} role="img" aria-label="预算消耗进度">
        {ratio !== null && <>
          <span className="cost-meter-actual" style={{ width: `${actualPct}%` }} />
          <span className="cost-meter-estimated" style={{ width: `${estimatedPct}%` }} />
        </>}
      </div>
      <div className="cost-meter-legend">
        <span><i className="cost-swatch-actual" />实际 {summary.actual > 0 ? `$${summary.actual.toFixed(2)}` : '—'}</span>
        <span><i className="cost-swatch-estimated" />估算 {summary.estimated > 0 ? `$${summary.estimated.toFixed(2)}` : '—'}</span>
        <span className="cost-unknown-chip"><i className="cost-swatch-unknown" />未知 {summary.unknownCount > 0 ? `${summary.unknownCount} 笔（不计入合计）` : '无'}</span>
      </div>
      <p className="cost-meter-total">
        {ratio === null
          ? `已知花费 $${known.toFixed(2)} · 未设预算`
          : `已知花费 $${known.toFixed(2)} / 预算 $${(limit ?? 0).toFixed(2)}${over ? ' · 已超限' : ''}`}
      </p>
    </div>
  );
}

/** 阶段汇总表：实际/有钱才显示金额、未知列只显示「未知（N 笔）」或 —，永不出现裸 0。 */
export function CostSummaryTable({ summary, stage }: { summary: CostSummary; stage: string }) {
  const rows = filterByStage(summary.stages, stage);
  return (
    <table className="cost-table">
      <thead>
        <tr><th>阶段</th><th className="num">实际</th><th className="num">估算</th><th className="num">未知</th><th className="num">调用数</th></tr>
      </thead>
      <tbody>
        {rows.length === 0 && <tr><td colSpan={5} className="unknown">暂无数据</td></tr>}
        {rows.map(row => (
          <tr key={row.stage}>
            <td>{stageLabel(row.stage)}</td>
            <td className="num">{formatStageAmount(row.actual, summary.currency)}</td>
            <td className="num">{formatStageAmount(row.estimated, summary.currency)}</td>
            <td className="num unknown">{formatStageUnknown(row.unknownCount)}</td>
            <td className="num">{row.calls}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** 调用明细表：金额列按三态渲染，unknown 一律「未知」（绝不 0）。 */
export function CostCallsTable({ calls, currency }: { calls: CostCallRow[]; currency: string }) {
  return (
    <table className="cost-table">
      <thead>
        <tr><th>时间</th><th>阶段</th><th>模型</th><th className="num">tokens 入/出</th><th className="num">金额</th></tr>
      </thead>
      <tbody>
        {calls.length === 0 && <tr><td colSpan={5} className="unknown">暂无调用记录</td></tr>}
        {calls.map(row => (
          <tr key={row.id}>
            <td>{formatAt(row.at)}</td>
            <td>{stageLabel(row.stage)}</td>
            <td>{row.provider}/{row.model}</td>
            <td className="num">{row.tokenIn === null && row.tokenOut === null ? '—' : `${row.tokenIn ?? '—'} / ${row.tokenOut ?? '—'}`}</td>
            <td className={`num${row.costState === 'unknown' ? ' unknown' : ''}`}>{formatCostCell(row.costState, row.costUsd, currency)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** 超限横幅：提示文案按策略走；「确认继续」按钮只在 confirm 策略且已超限时出现。 */
export function CostBudgetNotice({
  budget, overLimit, confirming, confirmed, onConfirm,
}: {
  budget: BudgetState;
  overLimit: boolean;
  confirming: boolean;
  confirmed: boolean;
  onConfirm: () => void;
}) {
  const text = budgetNotice(budget, overLimit);
  if (!text) return null;
  return (
    <div className="failure-banner" role="status">
      {text}
      {canConfirmContinue(budget, overLimit) && (
        <div className="retry-actions">
          <button className="button danger" type="button" disabled={confirming || confirmed} onClick={onConfirm}>
            {confirmed ? '已确认继续' : confirming ? '确认中…' : '确认继续'}
          </button>
        </div>
      )}
    </div>
  );
}

/** 预算表单：阈值 + 策略；校验走纯函数，错误就地显示。 */
export function BudgetForm({
  budget, saving, onSave,
}: {
  budget: BudgetState;
  saving: boolean;
  onSave: (limit: number | null, strategy: BudgetStrategy) => void;
}) {
  const [limitText, setLimitText] = useState(budget.limit === null ? '' : String(budget.limit));
  const [strategy, setStrategy] = useState<BudgetStrategy>(budget.strategy ?? 'confirm');
  const [localError, setLocalError] = useState('');

  useEffect(() => {
    setLimitText(budget.limit === null ? '' : String(budget.limit));
    setStrategy(budget.strategy ?? 'confirm');
  }, [budget.limit, budget.strategy]);

  function submit() {
    const limit = validateBudgetLimit(limitText);
    if (!limit.ok) { setLocalError(limit.message); return; }
    setLocalError('');
    onSave(limit.value, strategy);
  }

  return (
    <div>
      <label className="field-label" htmlFor="cost-budget-limit">预算阈值（USD，留空表示清除）</label>
      <div className="move-buttons">
        <input
          className="input"
          id="cost-budget-limit"
          inputMode="decimal"
          placeholder="例如 5.00"
          value={limitText}
          onChange={event => setLimitText(event.target.value)}
        />
      </div>
      <label className="field-label" htmlFor="cost-budget-strategy">超限策略</label>
      <select
        className="input"
        id="cost-budget-strategy"
        value={strategy}
        onChange={event => setStrategy(event.target.value === 'stop' ? 'stop' : 'confirm')}
      >
        <option value="confirm">confirm — 超限后可确认继续</option>
        <option value="stop">stop — 超限直接拦截</option>
      </select>
      {localError && <p className="error-text" role="alert">{localError}</p>}
      <div className="move-buttons">
        <button className="button primary" type="button" disabled={saving} onClick={submit}>
          {saving ? '保存中…' : '保存预算'}
        </button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 容器：取数 + 编排；projectId 缺省时提供项目选择器（/settings 全局页用）。
// ---------------------------------------------------------------------------

export function CostBudget({ projectId }: { projectId?: string }) {
  const [projects, setProjects] = useState<{ id: string; name: string }[]>([]);
  const [projectsLoaded, setProjectsLoaded] = useState(false);
  const [selectedId, setSelectedId] = useState(projectId ?? '');
  const [summary, setSummary] = useState<CostSummary | null>(null);
  const [calls, setCalls] = useState<CostCallRow[]>([]);
  const [callsTotal, setCallsTotal] = useState(0);
  const [stage, setStage] = useState('all');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [mock, setMock] = useState(false);
  const [saving, setSaving] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [reloadKey, setReloadKey] = useState(0);

  // 未给 projectId（/settings 页）时拉项目列表做选择器；给了就固定该项目。
  useEffect(() => {
    if (projectId) { setSelectedId(projectId); return; }
    let stopped = false;
    void fetch('/api/projects', { cache: 'no-store' })
      .then(response => (response.ok ? response.json() : []))
      .then((list: unknown) => {
        if (stopped || !Array.isArray(list)) return;
        const rows = list.map(item => ({ id: String((item as { id?: unknown }).id ?? ''), name: String((item as { name?: unknown }).name ?? '') })).filter(row => row.id);
        setProjects(rows);
        setSelectedId(current => current || rows[0]?.id || '');
      })
      .catch(() => { /* 列表失败不阻塞：选择器空置 + hint */ })
      .finally(() => { if (!stopped) setProjectsLoaded(true); });
    return () => { stopped = true; };
  }, [projectId]);

  // 汇总：项目切换 / 预算保存 / 确认继续 后重取。
  useEffect(() => {
    if (!selectedId) return;
    let stopped = false;
    void (async () => {
      const result = await loadSummary(selectedId);
      if (stopped) return;
      setSummary(result.data);
      setMock(current => current || result.mock);
    })();
    return () => { stopped = true; };
  }, [selectedId, reloadKey]);

  // 明细：分页与阶段筛选即时重取（后端不支持 stage 时前端再滤一次，幂等）。
  useEffect(() => {
    if (!selectedId) return;
    let stopped = false;
    void (async () => {
      const result = await loadCalls(selectedId, page, stage);
      if (stopped) return;
      setCalls(result.data.calls);
      setCallsTotal(result.data.total);
      setPageSize(result.data.pageSize || 20);
      setMock(current => current || result.mock);
    })();
    return () => { stopped = true; };
  }, [selectedId, page, stage, reloadKey]);

  async function saveBudget(limit: number | null, strategy: BudgetStrategy) {
    if (!selectedId) return;
    setSaving(true); setMessage(''); setError('');
    try {
      const response = await fetch(budgetPath(selectedId), {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ limit, currency: summary?.currency ?? 'USD', strategy }),
      });
      if (response.ok) {
        setMessage('预算已保存。');
      } else if (response.status === 404 || mock) {
        setSummary(current => (current ? { ...current, budget: { ...current.budget, limit, strategy } } : current));
        setMessage('Mock：预算已在本地保存（后端接口未就绪，接入后自动切换为真实保存）。');
        setMock(true);
      } else {
        const result = await response.json().catch(() => ({} as { error?: string }));
        throw new Error(result.error ?? `保存失败（HTTP ${response.status}）`);
      }
      setReloadKey(key => key + 1);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '保存预算失败');
    } finally {
      setSaving(false);
    }
  }

  async function confirmContinue() {
    if (!selectedId) return;
    setConfirming(true); setMessage(''); setError('');
    try {
      const response = await fetch(confirmPath(selectedId), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      if (response.ok) {
        setConfirmed(true);
        setMessage('已确认继续：本次超限放行，后续调用仍按预算策略校验。');
      } else if (response.status === 404 || mock) {
        setConfirmed(true);
        setMessage('Mock：已本地确认继续（后端接口未就绪，接入后自动切换为真实确认）。');
        setMock(true);
      } else {
        const result = await response.json().catch(() => ({} as { error?: string }));
        throw new Error(result.error ?? `确认失败（HTTP ${response.status}）`);
      }
      setReloadKey(key => key + 1);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '确认继续失败');
    } finally {
      setConfirming(false);
    }
  }

  const filteredCalls = filterByStage(calls, stage);
  const stages = stageOptions(summary, calls);

  return (
    <section className="settings-card" id="cost-budget">
      <p className="eyebrow">COSTS</p>
      <h2>成本与预算</h2>
      <p className="muted">按项目跟踪模型调用的三态费用（实际 / 估算 / 未知），设置预算阈值与超限策略。未知计价不计入合计、不显示为 0。</p>

      {!projectId && (
        <>
          <label className="field-label" htmlFor="cost-project">项目</label>
          <select className="input" id="cost-project" value={selectedId} onChange={event => { setSelectedId(event.target.value); setPage(1); setStage('all'); setConfirmed(false); }}>
            {projects.length === 0 && <option value="">{projectsLoaded ? '暂无项目' : '加载项目…'}</option>}
            {projects.map(project => <option key={project.id} value={project.id}>{project.name}</option>)}
          </select>
        </>
      )}

      {mock && <p className="cost-mock-badge" role="status">Mock 数据 · 后端接口未就绪（对接路径已按契约就位）</p>}

      {!summary && <p className="hint">{selectedId ? '加载成本数据…' : '请选择一个项目查看成本与预算。'}</p>}

      {summary && <>
        <CostMeter summary={summary} />
        <label className="field-label">预算设置</label>
        <BudgetForm budget={summary.budget} saving={saving} onSave={saveBudget} />
        <CostBudgetNotice
          budget={summary.budget}
          overLimit={isOverLimit(summary)}
          confirming={confirming}
          confirmed={confirmed}
          onConfirm={confirmContinue}
        />
        {message && <p className="settings-success" role="status">{message}</p>}
        {error && <p className="error-text" role="alert">{error}</p>}

        <label className="field-label" htmlFor="cost-stage">按阶段筛选</label>
        <select className="input" id="cost-stage" value={stage} onChange={event => { setStage(event.target.value); setPage(1); }}>
          <option value="all">全部阶段</option>
          {stages.map(item => <option key={item} value={item}>{stageLabel(item)}</option>)}
        </select>

        <p className="field-label">阶段汇总</p>
        <CostSummaryTable summary={summary} stage={stage} />

        <p className="field-label">调用明细（共 {callsTotal} 笔）</p>
        <CostCallsTable calls={filteredCalls} currency={summary.currency} />
        <div className="move-buttons">
          <button className="button subtle" type="button" disabled={page <= 1} onClick={() => setPage(value => Math.max(1, value - 1))}>上一页</button>
          <button className="button subtle" type="button" disabled={page * pageSize >= callsTotal} onClick={() => setPage(value => value + 1)}>下一页</button>
        </div>
      </>}
    </section>
  );
}
