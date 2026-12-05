import { NextResponse } from 'next/server';
import { StoryboardSchema, templateFromProject } from '@m2v/schema';
import { db } from '@/lib/db';
import { ProductionTemplateError, saveProductionTemplate } from '@/lib/production-templates';

export const runtime = 'nodejs';

/**
 * #344 从当前项目配置提取模板（MCP create 与页面「保存为方案」的服务端等价物）：
 * 只读项目快照，不修改项目本身；重名/上限由保存层报 409。
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  try {
    const project = await db.project.findUnique({ where: { id } });
    if (!project) return NextResponse.json({ error: '项目不存在' }, { status: 404 });
    if (!project.storyboardJson) return NextResponse.json({ error: '项目还没有分镜，无法提取模板' }, { status: 409 });
    const body = await request.json().catch(() => ({})) as { name?: unknown; renderPreset?: unknown };
    const board = StoryboardSchema.parse(JSON.parse(project.storyboardJson));
    const renderPreset = body.renderPreset === 'draft' ? 'draft' : 'full';
    const extracted = templateFromProject({ board, voiceId: project.voiceId, renderPreset });
    const requested = typeof body.name === 'string' ? body.name.trim() : '';
    const template = await saveProductionTemplate({ ...extracted, name: requested || extracted.name });
    return NextResponse.json({ template }, { status: 201 });
  } catch (error) {
    return NextResponse.json(
      {
        error: error instanceof Error ? error.message : '提取模板失败',
        ...(error instanceof ProductionTemplateError && error.code ? { code: error.code } : {}),
      },
      { status: error instanceof ProductionTemplateError ? error.status : 500 },
    );
  }
}
