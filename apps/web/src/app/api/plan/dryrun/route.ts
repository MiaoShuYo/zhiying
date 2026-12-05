import { NextResponse } from 'next/server';
import { z } from 'zod';
import { db } from '@/lib/db';
import { PlanInputError, buildDryRunPlan } from '@/lib/plan-engine';
import { readProductionTemplates } from '@/lib/production-templates';

export const runtime = 'nodejs';

const RequestSchema = z.object({
  workflow: z.object({
    kind: z.enum(['auto-video', 'batch', 'template-apply', 'review-resume']),
    version: z.string().max(20).optional(),
  }),
  inputs: z.unknown().optional(),
  gateTier: z.string().max(32).optional(),
});

/**
 * #370 DryRun 预览：零副作用（观测只读），产出契约 schema 定义的计划。
 * Web UI 与 MCP `zhiying_dryrun_plan` 都走这一个入口，保证同输入同指纹。
 */
export async function POST(request: Request) {
  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return NextResponse.json({ error: '请求不是合法 JSON' }, { status: 400 });
  }
  const parsed = RequestSchema.safeParse(payload);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message ?? '请求结构无效' }, { status: 400 });
  }
  try {
    const body = parsed.data;
    const inputs = (body.inputs ?? {}) as Record<string, unknown>;
    // 引用的对象必须真实存在——预览也不给不存在的项目/模板出计划。
    if (typeof inputs.projectId === 'string' && inputs.projectId) {
      const project = await db.project.findUnique({ where: { id: inputs.projectId }, select: { id: true } });
      if (!project) return NextResponse.json({ error: '项目不存在' }, { status: 404 });
    }
    if (body.workflow.kind === 'template-apply') {
      const templateId = typeof inputs.templateId === 'string' ? inputs.templateId : '';
      if (!templateId) return NextResponse.json({ error: 'template-apply 需要 templateId' }, { status: 400 });
      const template = (await readProductionTemplates()).find(item => item.id === templateId);
      if (!template) return NextResponse.json({ error: '找不到这个制作方案，可能已被删除' }, { status: 404 });
    }
    const plan = await buildDryRunPlan({ workflow: body.workflow, inputs: body.inputs, gateTier: body.gateTier });
    return NextResponse.json(plan);
  } catch (error) {
    if (error instanceof PlanInputError) return NextResponse.json({ error: error.message }, { status: 400 });
    return NextResponse.json({ error: error instanceof Error ? error.message : '计划生成失败' }, { status: 500 });
  }
}
