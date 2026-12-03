import { z } from 'zod';
import { AspectRatioSchema, FrameCardSchema, SubtitleSchema, TransitionDurationSchema, TransitionSchema } from './delivery';
import { BrandSnapshotSchema } from './brand-kit';
import { CodeVisualSchema } from './code-visual';
import { StyleIdSchema } from './style-id';
import { VisualBeatSchema, VisualPlanSchema, visualTemplateSupportsScene } from './visual-plan';
import { VisualDensitySettingsSchema, VisualBeatTimingDiagnosticSchema } from './visual-density';
import { StylePackIdSchema, StylePackProvenanceSchema } from './style-pack';
import { SoundEffectsSettingsSchema, SfxCueSchema } from './sound-effects';

export { StyleIdSchema } from './style-id';

export const SceneTypeSchema = z.enum(['title', 'text', 'bullets', 'diagram', 'comparison', 'chart', 'code', 'timeline', 'math', 'table', 'media', 'html']);

export const SceneSourceRefSchema = z.object({
  chapterIndex: z.number().int().nonnegative(),
  contentHash: z.string().regex(/^[a-f0-9]{64}$/),
  page: z.number().int().min(1).optional(),
});

/**
 * Fingerprint of a narration (FNV-1a over UTF-16 code units, 8 hex digits). An occurrence rule
 * stores the fingerprint of the narration it was selected in, so saving can tell a rule made for
 * the current text from one left over from an earlier text (#330). Not a security hash.
 */
export function narrationFingerprint(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

export const PronunciationRuleSchema = z.object({
  text: z.string().regex(/^[\u3400-\u9fff]{1,80}$/, '纠音词组需为 1 到 80 个汉字'),
  pinyin: z.array(z.string().regex(/^[a-züv]+[1-5]$/, '请填写带声调数字的拼音，如 hang2')).min(1).max(80),
  occurrence: z.number().int().positive().optional(),
  /** narrationFingerprint() of the narration an occurrence rule was created against. */
  narrationHash: z.string().regex(/^[a-f0-9]{8}$/).optional(),
}).refine(rule => rule.text.length === rule.pinyin.length, '每个汉字需要一个拼音');
export type PronunciationRule = z.infer<typeof PronunciationRuleSchema>;

export const SubtitleCueSchema = z.object({
  text: z.string().min(1).max(200),
  start: z.number().nonnegative(),
  end: z.number().positive(),
}).refine(cue => cue.end > cue.start, '字幕结束时间需晚于开始时间');
export type SubtitleCue = z.infer<typeof SubtitleCueSchema>;

const BaseSceneSchema = z.object({
  id: z.string().min(1),
  type: SceneTypeSchema,
  title: z.string().max(50).optional(),
  // #267: an empty narration is the documented clear-to-silence state and must save.
  narration: z.string(),
  pronunciationOverrides: z.array(PronunciationRuleSchema).max(200).optional(),
  pronunciationWarnings: z.array(z.string()).optional(),
  duration: z.number().positive().optional(),
  layout: z.enum(['auto', 'stack', 'columns', 'compact']).optional(),
  sceneStyle: StyleIdSchema.optional(),
  speechSpeed: z.number().min(0.5).max(3).optional(),
  sentencePause: z.number().min(0).max(3).optional(),
  sceneGap: z.number().min(0).max(10).optional(),
  audioDuration: z.number().nonnegative().optional(),
  audioKey: z.string().optional(),
  image: z.object({ fit: z.enum(['contain', 'cover']).default('contain'), zoom: z.number().min(1).max(3).default(1), x: z.number().min(0).max(100).default(50), y: z.number().min(0).max(100).default(50) }).optional(),
  audioSrc: z.string().optional(),
  wordTimings: z.array(z.object({ text: z.string(), start: z.number().nonnegative(), end: z.number().positive() })).optional(),
  subtitleCues: z.array(SubtitleCueSchema).max(60).optional(),
  sourcePage: z.number().int().min(1).optional(),
  sourceRef: SceneSourceRefSchema.optional(),
  visual: z.record(z.string(), z.unknown()).default({}),
  animation: z.string().optional(),
  styleOverride: z.record(z.string(), z.unknown()).optional(),
  /** Bounded renderer scale applied only by a reversible visual-overflow repair. */
  visualFitScale: z.number().min(0.78).max(1).optional(),
  /** Automatic QA may persist a static-motion fallback without changing source content. */
  visualStaticFallback: z.boolean().optional(),
  visualStaticFallbackReason: z.string().trim().max(240).optional(),
  visualPlan: VisualPlanSchema.optional(),
  visualBeats: z.array(VisualBeatSchema).max(80).optional(),
  visualBeatsProvenance: z.enum(['rule', 'user']).optional(),
  visualBeatTimingDiagnostic: VisualBeatTimingDiagnosticSchema.optional(),
  sfxCues: z.array(SfxCueSchema).max(80).optional(),
});

const STRUCTURED_CODE_KEYS = ['code', 'mode', 'beats', 'beforeCode', 'afterCode', 'buildSteps', 'diffBeats', 'traceSteps'] as const;

/** A code visual from before V1.6.8: explanation text and/or steps, and none of the structured fields. */
export function isLegacyCodeVisual(visual: Record<string, unknown>): boolean {
  if (STRUCTURED_CODE_KEYS.some(key => visual[key] !== undefined)) return false;
  const explanation = visual.explanation;
  const steps = visual.steps;
  const hasExplanation = typeof explanation === 'string' && explanation.trim().length > 0;
  const hasSteps = Array.isArray(steps) && steps.length > 0 && steps.every(step => typeof step === 'string');
  return (hasExplanation || hasSteps) && (explanation === undefined || typeof explanation === 'string') && (steps === undefined || hasSteps);
}

export const SceneSchema = BaseSceneSchema.superRefine((scene, ctx) => {
  if (scene.visualPlan && !visualTemplateSupportsScene(scene.visualPlan.templateId, scene.type)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['visualPlan', 'templateId'], message: `模板 ${scene.visualPlan.templateId} 不支持 ${scene.type} 场景` });
  }
  if (scene.visualPlan?.motionPresets.length) {
    const targetIds = new Set<string>(['scene-title', 'hero-copy', 'hero-stat', 'hero-stat-number', 'key-focus']);
    const itemIds = (value: unknown, prefix: string) => {
      if (!Array.isArray(value)) return;
      value.forEach((item, index) => {
        const record = item && typeof item === 'object' && !Array.isArray(item) ? item as Record<string, unknown> : {};
        targetIds.add(typeof record.id === 'string' && record.id.trim() ? record.id : `${prefix}-${index + 1}`);
        if (prefix === 'chart') { targetIds.add(`chart-value-${index + 1}`); targetIds.add(`chart-bar-${index + 1}`); }
      });
    };
    itemIds(scene.visual.items, scene.type === 'timeline' ? 'timeline' : scene.type === 'bullets' ? 'bullet' : 'item');
    itemIds(scene.visual.data, 'chart');
    itemIds(scene.visual.rows, 'table-row');
    if (Array.isArray(scene.visual.columns)) scene.visual.columns.forEach((_, index) => targetIds.add(`compare-${index + 1}`));
    if (Array.isArray(scene.visual.nodes)) {
      scene.visual.nodes.forEach((node, index) => {
        const record = node && typeof node === 'object' && !Array.isArray(node) ? node as Record<string, unknown> : {};
        targetIds.add(typeof record.id === 'string' && record.id.trim() ? record.id : `node-${index + 1}`);
        if (index > 0) targetIds.add(`flow-${index}`);
      });
    }
    for (const [key, value] of Object.entries(scene.visualPlan.elementMap)) { targetIds.add(key); targetIds.add(value); }
    for (const beat of [...(scene.visualBeats ?? []), ...scene.visualPlan.beats]) for (const targetId of beat.targetIds) targetIds.add(targetId);
    const beats = new Set([...(scene.visualBeats ?? []), ...scene.visualPlan.beats].map(beat => beat.id));
    scene.visualPlan.motionPresets.forEach((action, index) => {
      if (!targetIds.has(action.targetId)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['visualPlan', 'motionPresets', index, 'targetId'], message: `目标 ${action.targetId} 不存在于此场景` });
      if (!beats.has(action.beatRef)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['visualPlan', 'motionPresets', index, 'beatRef'], message: `beat ${action.beatRef} 不存在于此场景` });
    });
  }
  const cueBeatIds = new Set([...(scene.visualBeats ?? []), ...(scene.visualPlan?.beats ?? [])].map(beat => beat.id));
  scene.sfxCues?.forEach((cue, index) => {
    if (cue.beatRef && !cueBeatIds.has(cue.beatRef)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['sfxCues', index, 'beatRef'], message: `音效引用的 beat ${cue.beatRef} 不存在` });
  });
  if (scene.type === 'html' && (typeof scene.visual.html !== 'string' || !scene.visual.html.trim() || scene.visual.html.length > 20000)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['visual', 'html'], message: 'html 场景需要不超过 20000 个字符的 HTML 片段' });
  }
  if (scene.type === 'bullets') {
    const items = scene.visual.items;
    const validItem = (item: unknown): boolean => {
      if (typeof item === 'string') return true;
      if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
      const point = item as { text?: unknown; children?: unknown };
      return typeof point.text === 'string' && (point.children === undefined || (
        Array.isArray(point.children) && point.children.length <= 4 && point.children.every(child => typeof child === 'string')
      ));
    };
    if (!Array.isArray(items) || items.length < 1 || items.length > 5 || !items.every(validItem)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['visual', 'items'], message: 'bullets 场景需要 1 到 5 条要点；每条可为字符串或包含 text 与 children 的两层要点' });
    }
  }
  if (scene.type === 'comparison' && (!Array.isArray(scene.visual.columns) || scene.visual.columns.length !== 2)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['visual', 'columns'], message: 'comparison 场景需要两列 columns' });
  }
  if (scene.type === 'chart' && (!Array.isArray(scene.visual.data) || scene.visual.data.length < 1) && (!Array.isArray(scene.visual.nodes) || scene.visual.nodes.length < 2)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['visual'], message: '图表/图示场景需要 data 或至少两个 nodes' });
  }
  if (scene.type === 'timeline') {
    // #326: SceneView reads `item.date` / `item.label` directly, so `[null, null]` used to pass
    // here and crash preview and export. Every node must be an object with text fields.
    const items = scene.visual.items;
    const textField = (value: unknown) => typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value));
    const validNode = (item: unknown): boolean => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
      const node = item as { date?: unknown; label?: unknown };
      return textField(node.date) && textField(node.label);
    };
    if (!Array.isArray(items) || items.length < 2 || !items.every(validNode)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['visual', 'items'], message: 'timeline 场景至少需要两个时间节点，且每个节点都要有 date 和 label 文本' });
    }
  }
  if (scene.type === 'table') {
    // #214: headers are rendered as React children, so an object-valued header crashed the
    // preview/export. The width is captured once so the row callback stays type-safe.
    const headers: unknown = scene.visual.headers;
    const rows: unknown = scene.visual.rows;
    const width = Array.isArray(headers) ? headers.length : 0;
    const validHeaders = Array.isArray(headers) && width >= 1 && headers.every(header => typeof header === 'string');
    const validRows = Array.isArray(rows) && rows.length >= 1 && rows.every(row => Array.isArray(row) && row.length === width && row.every(cell => typeof cell === 'string'));
    if (!validHeaders || !validRows) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['visual'], message: 'table 场景需要 headers 和列数一致的非空 rows' });
    }
  }
  if (scene.type === 'math' && typeof scene.visual.formula !== 'string') {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['visual', 'formula'], message: 'math 场景需要公式文本' });
  }
  if (scene.type === 'text' && (typeof scene.visual.text !== 'string' || !scene.visual.text.trim())) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['visual', 'text'], message: 'text 场景需要非空文本' });
  }
  if (scene.type === 'media' && (typeof scene.visual.src !== 'string' || !/^(projects\/[A-Za-z0-9_-]+\/assets\/[^/]+)$/.test(scene.visual.src))) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['visual', 'src'], message: 'media 场景需要本地素材路径' });
  }
  if (scene.type === 'code' && isLegacyCodeVisual(scene.visual)) {
    // #162: pre-V1.6.8 code scenes only carry `explanation`/`steps`. The renderer still draws
    // them with the legacy layout, so they must keep loading, saving, rendering and restoring.
  } else if (scene.type === 'code') {
    // Code scenes share one structured visual between the Standard and HTML renderers; a code
    // scene without source or with illegal beat line numbers must never reach the timeline.
    const parsed = CodeVisualSchema.safeParse(scene.visual);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['visual', ...issue.path], message: issue.message });
      }
    }
  }
});

/** Basic delivery frame: a title card before the first scene or after the last one. */
export type FrameCard = z.infer<typeof FrameCardSchema>;

export type Transition = z.infer<typeof TransitionSchema>;

export const StoryboardSchema = z.object({
  title: z.string().min(1),
  brandKitId: z.string().max(64).optional(),
  brand: BrandSnapshotSchema.optional(),
  pronunciationRules: z.array(PronunciationRuleSchema.refine(rule => rule.occurrence === undefined, '项目规则不能指定出现位置')).max(200).optional(),
  aspectRatio: AspectRatioSchema.default('16:9'),
  styleId: StyleIdSchema,
  stylePack: StylePackIdSchema.optional(),
  /** Captured license/source record; optional so older project snapshots remain valid. */
  stylePackProvenance: StylePackProvenanceSchema.optional(),
  soundEffects: SoundEffectsSettingsSchema.optional(),
  durationTarget: z.number().positive().optional(),
  subtitles: SubtitleSchema.optional(),
  bgmSrc: z.string().optional(),
  /** Keeps the selected local BGM while allowing an independent one-click mute. */
  bgmEnabled: z.boolean().default(true),
  bgmVolume: z.number().min(0).max(1).default(0.12),
  bgmFadeIn: z.number().min(0).max(10).default(1),
  bgmFadeOut: z.number().min(0).max(10).default(1),
  intro: FrameCardSchema.optional(),
  outro: FrameCardSchema.optional(),
  transition: TransitionSchema,
  transitionDuration: TransitionDurationSchema.optional(),
  visualDensity: VisualDensitySettingsSchema.optional(),
  reducedMotion: z.boolean().optional(),
  scenes: z.array(SceneSchema).min(1),
}).superRefine((storyboard, ctx) => {
  if (storyboard.stylePackProvenance && storyboard.stylePackProvenance.stylePackId !== storyboard.stylePack) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['stylePackProvenance', 'stylePackId'], message: '风格包许可记录必须对应当前选用的风格包' });
  }
  if (storyboard.bgmSrc && !/^(?:projects\/[A-Za-z0-9_-]+\/assets\/[^/]+|audio\/[^/]+)$/.test(storyboard.bgmSrc)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['bgmSrc'], message: 'BGM 必须引用本地项目素材' });
  }
});
export const ProjectStatusSchema = z.enum(['awaiting_source_review', 'created', 'extracting', 'analyzing', 'writing', 'storyboarding', 'awaiting_review', 'generating_audio', 'building_timeline', 'rendering', 'encoding', 'completed', 'failed']);
export const JobStatusSchema = z.enum(['queued', 'running', 'cancelling', 'cancelled', 'completed', 'failed']);

export const StyleSchema = z.object({
  id: StyleIdSchema,
  name: z.string(),
  visual: z.object({ mode: z.enum(['light', 'dark']), background: z.enum(['solid', 'gradient', 'grid', 'paper']), density: z.enum(['minimal', 'balanced', 'dense']) }),
  typography: z.object({ headingFont: z.string(), bodyFont: z.string(), titleScale: z.number(), bodyScale: z.number(), maxWordsPerScreen: z.number() }),
  layout: z.object({ padding: z.number(), alignment: z.enum(['center', 'left']), cardStyle: z.enum(['none', 'flat', 'soft']), borderRadius: z.number() }),
  motion: z.object({ pace: z.enum(['slow', 'medium', 'fast']), entrance: z.enum(['fade', 'slide', 'scale', 'kinetic']), transition: z.enum(['fade', 'slide', 'cut', 'zoom']) }),
  narration: z.object({ tone: z.enum(['teacher', 'professional', 'casual', 'energetic']), speed: z.number() }),
});

export type Scene = z.infer<typeof SceneSchema>;
export type SceneType = z.infer<typeof SceneTypeSchema>;
export type Storyboard = z.infer<typeof StoryboardSchema>;
export type StyleId = z.infer<typeof StyleIdSchema>;

export * from "./batch";
export * from "./brand-kit";
export * from "./brand-layout";
export * from "./captions";
export * from "./code-diff";
export * from "./code-mode";
export * from "./code-timeline";
export * from "./code-tokens";
export * from "./code-viewport";
export * from "./code-visual";
export * from "./delivery";
export * from "./editor";
export * from "./estimate";
export * from "./export-flow";
export * from "./presets";
export * from "./preflight";
export * from "./production-template";
export * from "./qc";
export * from "./render-plan";
export * from "./render-validation";
export * from "./scene-html";
export * from "./timeline";
export * from "./visual-plan";
export * from "./motion";
export * from "./visual-density";
export * from "./visual-timeline";
export * from "./table-staging";
export * from "./style-pack";
export * from "./visual-qa";
export * from "./sound-effects";
