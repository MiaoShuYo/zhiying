import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { NextResponse, after } from 'next/server';
import { assertPlanShape, buildDryRunPlan, PlanInputError, type DryRunPlan } from '@/lib/plan-engine';
import { createProject, processProject } from '@/lib/pipeline';
import { POST as applyTemplatePost } from '@/app/api/projects/[id]/production-template/route';
import { POST as reviewPost } from '@/app/api/projects/[id]/review/route';

export const runtime = 'nodejs';

/**
 * #370 执行入口（设计稿 §4.3/§8）：执行前**同源数据重算指纹**，与回传计划逐位比对——
 * 改参/环境变化 → `plan_stale`；过期 → `plan_expired`；有阻断错误 → `plan_has_errors`；
 * 同一计划只执行一次（`already_executed`，MCP 侧 #368 jti 是第二道保险）。
 * 分发按 workflow.kind 走既有执行链：auto-video/batch → 建项目并排队分镜链（与计划
 * 步骤 1-2 一致，语音/渲染由任务链后续推进）；template-apply → 制作方案应用路由；
 * review-resume → 审核批准路由（批准即原子续跑，#342 定调）。
 */

const executionsDir = () => resolve(process.cwd(), '../..', 'data', 'plan-executions');
const ledgerFile = (fingerprint: string) => resolve(executionsDir(), `${fingerprint.replace(/^sha256:/, '')}.json`);

async function alreadyExecuted(fingerprint: string): Promise<boolean> {
  try { await readFile(ledgerFile(fingerprint), 'utf8'); return true; } catch { return false; }
}

async function markExecuted(fingerprint: string, kind: string): Promise<void> {
  const target = ledgerFile(fingerprint);
  await mkdir(dirname(target), { recursive: true });
  const temporary = `${target}.tmp`;
  await writeFile(temporary, JSON.stringify({ fingerprint, kind, at: new Date().toISOString() }), 'utf8');
  await rename(temporary, target);
}

/** auto-video / batch 的步骤 1-2：建项目并排队分镜链（after 在无请求上下文的测试环境会抛，兜底不影响生产）。 */
async function startAutoChain(inputs: Record<string, unknown>): Promise<{ projectId: string; status: string }> {
  const topic = typeof inputs.topic === 'string' ? inputs.topic : '';
  const sourceText = typeof inputs.sourceText === 'string' ? inputs.sourceText : '';
  const project = await createProject({
    name: topic || sourceText.slice(0, 20) || '批量视频',
    text: sourceText || topic,
    styleId: typeof inputs.styleId === 'string' ? inputs.styleId : 'minimal-tech',
    aspectRatio: typeof inputs.aspectRatio === 'string' ? inputs.aspectRatio : '16:9',
    importMode: 'rebuild',
    generationMode: 'standard',
    stylePack: '',
    file: null,
    preferLocalAI: false,
    brandKitId: '',
  });
  try {
    after(async () => processProject(project.id, 'extracting', false));
  } catch {
    // 测试环境（无 Next 请求上下文）：项目已建、状态已置，分镜链由恢复机制推进。
  }
  return { projectId: project.id, status: project.status };
}

function dispatchFailure(response: Response): NextResponse {
  return new NextResponse(response.body, { status: response.status, headers: response.headers });
}

export async function POST(request: Request) {
  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return NextResponse.json({ error: '请求不是合法 JSON' }, { status: 400 });
  }
  const { plan, gateTier } = (payload ?? {}) as { plan?: DryRunPlan; gateTier?: string };
  if (!plan) {
    return NextResponse.json({ error: '缺少 plan 对象', code: 'plan_invalid' }, { status: 400 });
  }
  const shape = assertPlanShape(plan);
  if (!shape.valid) {
    return NextResponse.json({ error: `计划结构无效：${shape.errors.slice(0, 3).join('；')}`, code: 'plan_invalid' }, { status: 400 });
  }
  if (plan.diagnostics.errors.length) {
    return NextResponse.json(
      { error: `计划存在 ${plan.diagnostics.errors.length} 个阻断错误，不可执行：${plan.diagnostics.errors.map(item => item.message).join('；')}`, code: 'plan_has_errors' },
      { status: 409 },
    );
  }
  if (Date.parse(plan.expiresAt) <= Date.now()) {
    return NextResponse.json({ error: '计划已过期，请重新预览后再执行', code: 'plan_expired' }, { status: 409 });
  }
  // 单次执行台账先于重算：执行成功会改变项目状态，重放必须报 already_executed 而不是被自己的
  // 副作用误判成 plan_stale（未执行过的计划走不到这里，漂移仍由下方重算拒绝）。
  if (await alreadyExecuted(plan.fingerprint)) {
    return NextResponse.json({ error: '该计划已执行过，单次执行防重放；请重新预览生成新计划', code: 'already_executed' }, { status: 409 });
  }
  // 执行时重算：同一份 workflow/inputs/tier 走同一引擎，指纹或状态摘要任一漂移即拒绝。
  let recomputed: DryRunPlan;
  try {
    recomputed = await buildDryRunPlan({ workflow: plan.workflow, inputs: plan.inputs, gateTier });
  } catch (error) {
    const message = error instanceof PlanInputError ? error.message : error instanceof Error ? error.message : '重算失败';
    return NextResponse.json({ error: `计划无法按当前状态重算（${message}），请重新预览`, code: 'plan_stale' }, { status: 409 });
  }
  if (recomputed.fingerprint !== plan.fingerprint) {
    return NextResponse.json({ error: '计划指纹与当前输入/环境不一致（参数或状态已变化），请重新预览后再执行', code: 'plan_stale' }, { status: 409 });
  }

  try {
    const inputs = plan.inputs as Record<string, unknown>;
    if (plan.workflow.kind === 'auto-video') {
      const execution = await startAutoChain(inputs);
      await markExecuted(plan.fingerprint, plan.workflow.kind);
      return NextResponse.json({ ok: true, fingerprint: plan.fingerprint, kind: plan.workflow.kind, execution, note: '资料与分镜链已排队，语音/渲染/导出由任务链后续推进' }, { status: 202 });
    }
    if (plan.workflow.kind === 'batch') {
      const items = Array.isArray(inputs.items) ? (inputs.items as Record<string, unknown>[]) : [];
      const projects: { itemId: string; projectId: string }[] = [];
      for (const [index, item] of items.entries()) {
        const execution = await startAutoChain(item);
        projects.push({ itemId: String(index), projectId: execution.projectId });
      }
      await markExecuted(plan.fingerprint, plan.workflow.kind);
      return NextResponse.json({ ok: true, fingerprint: plan.fingerprint, kind: plan.workflow.kind, execution: { projects }, note: '各批次项目已创建并排队分镜链' }, { status: 201 });
    }
    if (plan.workflow.kind === 'template-apply') {
      const projectId = String(inputs.projectId);
      const response = await applyTemplatePost(
        new Request(`http://localhost/api/projects/${projectId}/production-template`, {
          method: 'POST',
          body: JSON.stringify({
            templateId: inputs.templateId,
            ...(inputs.overrides ? { overrides: inputs.overrides } : {}),
            applyVoice: inputs.applyVoice ?? true,
            applyScenes: inputs.applyScenes ?? true,
            applyExport: inputs.applyExport ?? true,
          }),
        }),
        { params: Promise.resolve({ id: projectId }) },
      );
      if (!response.ok) return dispatchFailure(response);
      await markExecuted(plan.fingerprint, plan.workflow.kind);
      return NextResponse.json({ ok: true, fingerprint: plan.fingerprint, kind: plan.workflow.kind, execution: await response.json() }, { status: response.status });
    }
    // review-resume：批准即原子续跑（#342），计划的 resume 步骤由此隐含完成。
    const projectId = String(inputs.projectId);
    const response = await reviewPost(
      new Request(`http://localhost/api/projects/${projectId}/review`, { method: 'POST', body: JSON.stringify({ action: 'approve' }) }),
      { params: Promise.resolve({ id: projectId }) },
    );
    if (!response.ok) return dispatchFailure(response);
    await markExecuted(plan.fingerprint, plan.workflow.kind);
    return NextResponse.json({ ok: true, fingerprint: plan.fingerprint, kind: plan.workflow.kind, execution: await response.json(), note: '批准即续跑，任务链已从挂起处继续' }, { status: response.status });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : '执行失败', code: 'dispatch_failed' }, { status: 500 });
  }
}
