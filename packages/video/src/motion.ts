import type { MotionAction, Scene } from '@m2v/schema';
import type { CSSProperties } from 'react';
import { resolveVisualBeatTimeline } from '@m2v/schema';

const clamp01 = (value: number) => Math.min(1, Math.max(0, value));

function ease(value: number, preset: MotionAction['easingPreset']): number {
  const t = clamp01(value);
  switch (preset) {
    case 'linear': return t;
    case 'ease-in': return t * t;
    case 'ease-out': return 1 - (1 - t) * (1 - t);
    case 'ease-in-out': return t < .5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
    case 'spring-lite': return clamp01(1 - Math.cos(t * Math.PI * 1.5) * Math.exp(-5 * t));
    default: return t * t * (3 - 2 * t);
  }
}

function actionWindow(action: MotionAction, fps: number, frames: ReturnType<typeof resolveVisualBeatTimeline>) {
  const beat = frames.find(window => window.id === action.beatRef);
  if (!beat) return null;
  const next = frames.find(window => window.startFrame > beat.startFrame);
  const duration = action.durationPolicy === 'fixed'
    ? Math.max(1, action.durationFrames ?? Math.round(fps * .4))
    : action.durationPolicy === 'until-next'
      ? Math.max(1, (next?.startFrame ?? beat.endFrame) - beat.startFrame)
      : Math.max(1, beat.endFrame - beat.startFrame);
  const end = Math.min(beat.startFrame + duration, frames.at(-1)!.endFrame);
  const delay = action.action === 'stagger' ? action.parameters.delayFrames
    : action.action === 'reveal' ? action.parameters.staggerFrames : 0;
  const start = beat.startFrame + delay;
  return { start, end: Math.max(start + 1, end) };
}

function actionProgress(frame: number, window: { start: number; end: number }): number {
  if (frame < window.start) return 0;
  if (frame >= window.end - 1) return 1;
  return (frame - window.start) / (window.end - 1 - window.start);
}

function beatFocusStyle(targetId: string, frames: ReturnType<typeof resolveVisualBeatTimeline>, frame: number): CSSProperties {
  const stages = frames.filter(window => window.targetIds.includes(targetId));
  if (!stages.length) return {};
  const first = stages[0];
  if (frame < first.startFrame) return { opacity: .12 };
  const active = stages.find(window => frame >= window.startFrame && frame < window.endFrame);
  return active ? { opacity: 1 } : { opacity: .52 };
}

function actionStyle(action: MotionAction, frame: number, window: { start: number; end: number }, frames: ReturnType<typeof resolveVisualBeatTimeline>): CSSProperties {
  const raw = actionProgress(frame, window);
  const progress = ease(raw, action.easingPreset);
  switch (action.action) {
    case 'reveal': {
      const distance = (1 - progress) * 18;
      const direction = action.parameters.direction;
      const translate = direction === 'up' ? `translateY(${distance}px)` : direction === 'down' ? `translateY(${-distance}px)` : direction === 'left' ? `translateX(${distance}px)` : direction === 'right' ? `translateX(${-distance}px)` : `scale(${.96 + progress * .04})`;
      return { opacity: progress, transform: translate };
    }
    case 'stagger': return { opacity: progress };
    case 'focus-dim': {
      const dim = action.parameters.dimOpacity;
      if (frame >= window.end) {
        const focused = frames.some(beat => beat.targetIds.includes(action.targetId) && frame >= beat.startFrame && frame < beat.endFrame);
        return { opacity: focused ? 1 : dim };
      }
      return { opacity: dim + (1 - dim) * progress };
    }
    case 'highlight': return { filter: `brightness(${1 + progress * action.parameters.strength * .35})`, transform: `scale(${1 + progress * .025})`, boxShadow: `0 0 ${Math.round(progress * 30)}px currentColor` };
    case 'number-count': return {};
    case 'bar-grow': return { transform: `scaleY(${action.parameters.startPercent / 100 + (1 - action.parameters.startPercent / 100) * progress})`, transformOrigin: 'bottom' };
    case 'line-draw': return { clipPath: `inset(0 ${100 - action.parameters.startPercent - (100 - action.parameters.startPercent) * progress}% 0 0)` };
    case 'arrow-flow': return { transform: `translateX(${Math.sin(progress * Math.PI * 2) * 3 * action.parameters.speed}px)` };
    case 'group-expand': return { transform: `scale(${action.parameters.startScale + (1 - action.parameters.startScale) * progress})` };
    case 'morph-lite': return { borderRadius: `${Math.round(8 + 20 * action.parameters.intensity * progress)}px` };
    case 'annotation': {
      const shift = Math.round((1 - progress) * 10);
      const side = action.parameters.placement;
      return { opacity: progress, transform: side === 'top' ? `translateY(${shift}px)` : side === 'bottom' ? `translateY(${-shift}px)` : side === 'left' ? `translateX(${shift}px)` : `translateX(${-shift}px)` };
    }
  }
}

/** Frame-pure mapping from whitelisted actions in beat order to CSS primitives. */
function motionStyleForTargetUnsafe(input: { targetId: string; scene: Scene; frame: number; fps: number; reducedMotion?: boolean }): CSSProperties {
  const { targetId, scene, frame, fps } = input;
  const presets = (scene.visualPlan?.motionPresets ?? []).filter(action => action.targetId === targetId);
  const frames = resolveVisualBeatTimeline(scene, fps);
  const actions = presets.flatMap(action => {
    const window = actionWindow(action, fps, frames);
    return window ? [{ action, window }] : [];
  }).sort((a, b) => a.window.start - b.window.start);
  if (input.reducedMotion) {
    const fallback = actions.at(-1)?.action.reducedMotionFallback;
    if (fallback === 'fade') return { opacity: 1 };
    if (fallback === 'highlight') return { outline: '2px solid currentColor', outlineOffset: 4 };
    return {};
  }
  if (!actions.length) return beatFocusStyle(targetId, frames, frame);

  const active = actions.filter(({ window }) => frame >= window.start);
  if (!active.length) active.push(actions[0]);
  const latestByKind = new Map<MotionAction['action'], typeof actions[number]>();
  for (const item of active) {
    latestByKind.delete(item.action.action);
    latestByKind.set(item.action.action, item);
  }
  const style: CSSProperties = {};
  for (const { action, window } of latestByKind.values()) {
    const next = actionStyle(action, frame, window, frames);
    if (style.transform && next.transform) next.transform = `${style.transform} ${next.transform}`;
    Object.assign(style, next);
  }
  return style;
}

/** Animation calculation failures keep the complete target visible in its static state. */
export function motionStyleForTarget(input: { targetId: string; scene: Scene; frame: number; fps: number; reducedMotion?: boolean }): CSSProperties {
  try {
    return motionStyleForTargetUnsafe(input);
  } catch {
    return {};
  }
}

export function animatedNumberValue(input: { targetId: string; value: number; scene: Scene; frame: number; fps: number; reducedMotion?: boolean }): string {
  const staticValue = input.value.toLocaleString();
  try {
    const actions = input.scene.visualPlan?.motionPresets.filter(
      (item): item is Extract<MotionAction, { action: 'number-count' }> => item.targetId === input.targetId && item.action === 'number-count',
    );
    if (!actions?.length || input.reducedMotion) return staticValue;
    const frames = resolveVisualBeatTimeline(input.scene, input.fps);
    const scheduled = actions.flatMap(action => {
      const window = actionWindow(action, input.fps, frames);
      return window ? [{ action, window }] : [];
    }).sort((a, b) => a.window.start - b.window.start);
    const current = scheduled.filter(({ window }) => input.frame >= window.start).at(-1) ?? scheduled[0];
    if (!current) return staticValue;
    const { action, window } = current;
    const progress = ease(actionProgress(input.frame, window), action.easingPreset);
    const decimals = action.parameters.decimals;
    return (input.value * progress).toLocaleString(undefined, { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
  } catch {
    return staticValue;
  }
}
