import { NextResponse } from 'next/server';
import { z } from 'zod';
import { AspectRatioSchema, StoryboardSchema, templateBoardPatch, templateChanges, templateScenePatch, type ProductionTemplate, type Storyboard } from '@m2v/schema';
import { db } from '@/lib/db';
import { saveStoryboard } from '@/lib/pipeline';
import { getProjectLock, projectLockedResponse } from '@/lib/project-lock';
import { readProductionTemplates, validateTemplateDependencies } from '@/lib/production-templates';

export const runtime = 'nodejs';

/** #344 参数覆盖白名单：只有这些字段允许在单次应用中覆盖模板值，非法字段/越界值直接 400。
 * strictObject：未知键不再被 zod 静默剥离——白名单的意义就是「名单外即拒绝」（C4 修复）。 */
const OverridesSchema = z.strictObject({
  voiceId: z.string().max(120),
  speechSpeed: z.number().min(0.5).max(3),
  sentencePause: z.number().min(0).max(3),
  sceneGap: z.number().min(0).max(10),
  aspectRatio: AspectRatioSchema.removeDefault(),
  renderPreset: z.enum(['full', 'draft']),
  model: z.enum(['f5', 'mimo']),
  prompt: z.string().max(2000),
  // 步骤开关按位合并（#343 批量场景会临时关某步），不整体替换。
  steps: z.strictObject({
    source: z.boolean(),
    storyboard: z.boolean(),
    voice: z.boolean(),
    render: z.boolean(),
    export: z.boolean(),
  }).partial(),
}).partial();

/** Applies one saved production template: voice, project-level settings and the per-scene timing. */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const lock = await getProjectLock(id);
  if (!lock.exists) return NextResponse.json({ error: '项目不存在' }, { status: 404 });
  if (lock.locked) return projectLockedResponse(lock.reason);
  try {
    const body = await request.json() as { templateId?: unknown; applyVoice?: unknown; applyScenes?: unknown; applyExport?: unknown; renderPreset?: unknown; overrides?: unknown };
    const template = (await readProductionTemplates()).find(item => item.id === body.templateId);
    if (!template) return NextResponse.json({ error: '找不到这个制作方案，可能已被删除' }, { status: 404 });
    const project = await db.project.findUniqueOrThrow({ where: { id } });
    if (!project.storyboardJson) return NextResponse.json({ error: '项目还没有分镜，无法应用制作方案' }, { status: 409 });
    const board = StoryboardSchema.parse(JSON.parse(project.storyboardJson));
    const applyExport = body.applyExport !== false;
    const applyScenes = body.applyScenes !== false;
    const applyVoice = body.applyVoice !== false;
    // #344 参数覆盖：白名单字段覆盖在模板快照之上，只作用于本次应用，模板本体不动。
    const overrides = OverridesSchema.safeParse(body.overrides ?? {});
    if (!overrides.success) {
      const issue = overrides.error.issues[0];
      const keys = (issue as { keys?: string[] } | undefined)?.keys?.join('、');
      const path = issue?.path?.length ? `overrides.${issue.path.join('.')}` : 'overrides';
      return NextResponse.json(
        { error: issue?.code === 'unrecognized_keys' && keys ? `${path} 不支持字段 ${keys}` : issue?.message ?? '参数覆盖无效' },
        { status: 400 },
      );
    }
    const { steps: stepsOverride, ...scalarOverrides } = overrides.data;
    const effective: ProductionTemplate = { ...template, ...scalarOverrides, steps: { ...template.steps, ...stepsOverride } };
    // #344 依赖校验：缺失返回明确缺项，且在任何写操作之前拦截（零副作用）。
    const missing = await validateTemplateDependencies(effective, { checkVoice: applyVoice });
    if (missing.length) return NextResponse.json({ error: '模板依赖缺失，未做任何修改', missing }, { status: 422 });
    const impact = templateChanges(board, project.voiceId, effective, body.renderPreset === 'draft' ? 'draft' : 'full');
    const patch = templateBoardPatch(effective);
    const settings = templateScenePatch(effective);
    const staleAudio: number[] = [];
    // #243: switching the voice makes every recording stale, independently of the scene-settings
    // switch; otherwise preflight and rendering kept using audio made with the previous voice.
    const voiceChanged = applyVoice && Boolean(effective.voiceId) && effective.voiceId !== project.voiceId;
    const resetAudio = { audioSrc: undefined, audioKey: undefined, audioDuration: undefined, wordTimings: undefined, subtitleCues: undefined };
    const next: Storyboard = {
      ...board,
      ...(applyExport ? patch : {}),
      scenes: board.scenes.map((scene, index) => {
        const timingChanged = applyScenes && ((scene.speechSpeed ?? 1) !== settings.speechSpeed || (scene.sentencePause ?? 0.12) !== settings.sentencePause);
        if ((timingChanged || voiceChanged) && scene.audioSrc) staleAudio.push(index);
        return {
          ...scene,
          ...(applyScenes ? settings : {}),
          // Speech changed, so the cached voice track no longer matches the narration.
          ...(timingChanged || voiceChanged ? resetAudio : {}),
        };
      }),
    };
    // #238: guarded by the revision this board was read at, so a stale template application fails
    // with a save conflict instead of overwriting a newer storyboard.
    await saveStoryboard(id, next, project.revision);
    if (applyVoice && effective.voiceId && effective.voiceId !== project.voiceId) {
      await db.project.update({ where: { id }, data: { voiceId: effective.voiceId } });
    }
    return NextResponse.json({
      ok: true,
      voice: applyVoice && Boolean(effective.voiceId) && effective.voiceId !== project.voiceId,
      changedCount: impact.changedCount,
      sceneCount: applyScenes ? impact.sceneCount : 0,
      staleAudio,
      // Export quality is chosen per render, so the client adopts this as the render-tab default.
      renderPreset: effective.renderPreset,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : '应用制作方案失败';
    return NextResponse.json({ error: message }, { status: message.startsWith('保存冲突') ? 409 : 500 });
  }
}
