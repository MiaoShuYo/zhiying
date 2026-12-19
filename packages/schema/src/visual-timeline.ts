import type { Scene } from './index';
import type { VisualBeat } from './visual-plan';
import type { VisualBeatTimingDiagnostic } from './visual-density';

export type VisualBeatFrame = { id: string; startFrame: number; endFrame: number; targetIds: string[]; label?: string; narrationText: string };
type FrameWindow = { start: number; end: number };
type TimedText = { text: string; start: number; end: number };

export const MIN_FALLBACK_BEAT_DWELL_SECONDS = 1.25;

function normalized(value: string): string {
  return value.normalize('NFKC').replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase();
}

export function effectiveVisualBeats(scene: Pick<Scene, 'visualBeats' | 'visualPlan'>): VisualBeat[] {
  return scene.visualBeats?.length ? scene.visualBeats : scene.visualPlan?.beats ?? [];
}

function alignTimedText(texts: readonly string[], entries: TimedText[], fps: number): (FrameWindow | null)[] {
  let joined = '';
  const ranges: { from: number; to: number; start: number; end: number }[] = [];
  for (const entry of entries) {
    if (!entry || !Number.isFinite(entry.start) || !Number.isFinite(entry.end) || entry.end <= entry.start || entry.start < 0) continue;
    const chunk = normalized(entry.text);
    if (!chunk) continue;
    ranges.push({ from: joined.length, to: joined.length + chunk.length, start: entry.start, end: entry.end });
    joined += chunk;
  }
  let cursor = 0;
  return texts.map(text => {
    const target = normalized(text);
    if (!target) return null;
    const offset = joined.indexOf(target, cursor);
    if (offset < 0) return null;
    const endOffset = offset + target.length;
    const first = ranges.find(range => range.from <= offset && offset < range.to);
    const last = ranges.find(range => range.from < endOffset && endOffset <= range.to);
    if (!first || !last) return null;
    cursor = endOffset;
    const start = Math.round(first.start * fps);
    return { start, end: Math.max(start + 1, Math.round(last.end * fps)) };
  });
}

function alignNarration(scene: Scene, texts: readonly string[], fps: number) {
  const words = alignTimedText(texts, scene.wordTimings ?? [], fps);
  const cues = alignTimedText(texts, scene.subtitleCues ?? [], fps);
  const spoken = texts.map(text => Boolean(normalized(text)));
  const coversAll = (matches: (FrameWindow | null)[]) => spoken.some(Boolean)
    && spoken.every((hasText, index) => !hasText || matches[index]);
  if (coversAll(words)) return { source: 'wordTimings' as const, windows: words };
  if (coversAll(cues)) return { source: 'subtitleCues' as const, windows: cues };

  let previousStart = 0;
  const windows = texts.map((_, index) => {
    const window = [words[index], cues[index]].find(candidate => candidate && candidate.start >= previousStart) ?? null;
    if (window) previousStart = window.start;
    return window;
  });
  return { source: windows.some(Boolean) ? 'mixed' as const : 'uniform-fallback' as const, windows };
}

/** True only when every narration group has a complete match in order. */
export function hasVisualBeatTimingForGroups(scene: Scene, texts: readonly string[]): boolean {
  return texts.length > 0 && alignNarration(scene, texts, 30).windows.every(Boolean);
}

export function hasVisualBeatTimingForText(scene: Scene, text: string): boolean {
  return hasVisualBeatTimingForGroups(scene, [text]);
}

export function autoExtendedOriginalDuration(scene: Scene): number | undefined {
  const previous = scene.visualBeatTimingDiagnostic;
  return previous?.fallbackDurationExtended && scene.duration === previous.effectiveDurationSeconds
    ? previous.originalDurationSeconds : undefined;
}

function resolveWindows(beats: VisualBeat[], durationFrames: number, scene: Scene, fps: number): FrameWindow[] {
  const { windows: alignedWindows } = alignNarration(scene, beats.map(beat => beat.narrationText), fps);
  const windows = beats.map((_, index) => {
    const aligned = alignedWindows[index];
    if (aligned) return aligned;
    return { start: Math.round(durationFrames * index / beats.length), end: Math.round(durationFrames * (index + 1) / beats.length) };
  });
  let cursor = 0;
  return windows.map((window, index) => {
    const reserve = durationFrames - (beats.length - 1 - index);
    const start = Math.min(Math.max(cursor, window.start, 0), reserve - 1);
    const end = index === beats.length - 1 ? durationFrames : Math.min(Math.max(start + 1, window.end), reserve);
    cursor = end;
    return { start, end };
  });
}

/**
 * Describes which timing source can cover the current semantic beats. Uniform
 * fallback gets a readable minimum dwell and may extend the visual scene; real
 * word/caption windows always keep their original times.
 */
export function getVisualBeatTimingDiagnostic(scene: Scene, originalDurationOverride?: number): VisualBeatTimingDiagnostic {
  const beats = effectiveVisualBeats(scene);
  const { source } = alignNarration(scene, beats.map(beat => beat.narrationText), 30);
  const originalDurationSeconds = Math.max(
    3,
    originalDurationOverride ?? autoExtendedOriginalDuration(scene) ?? scene.duration ?? 6,
    scene.audioDuration ?? 0,
  );
  const effectiveDurationSeconds = source === 'uniform-fallback'
    ? Math.max(originalDurationSeconds, beats.length * MIN_FALLBACK_BEAT_DWELL_SECONDS)
    : originalDurationSeconds;
  const extensionSeconds = Math.max(0, effectiveDurationSeconds - originalDurationSeconds);
  return {
    source,
    minimumDwellSeconds: MIN_FALLBACK_BEAT_DWELL_SECONDS,
    originalDurationSeconds,
    effectiveDurationSeconds,
    fallbackDurationExtended: extensionSeconds > 0,
    extensionSeconds,
  };
}

/** Pure semantic beat → word/caption timing → Remotion frame conversion. */
export function resolveVisualBeatTimeline(scene: Scene, fpsInput = 30): VisualBeatFrame[] {
  const beats = effectiveVisualBeats(scene);
  if (!beats.length) return [];
  const fps = Number.isFinite(fpsInput) && fpsInput > 0 ? fpsInput : 30;
  const seconds = getVisualBeatTimingDiagnostic(scene).effectiveDurationSeconds;
  const durationFrames = Math.max(1, Math.round((Number.isFinite(seconds) ? seconds : 6) * fps));
  // If there are fewer frames than beats, keep the earliest stages instead of emitting overlapping windows.
  const visibleBeats = beats.slice(0, durationFrames);
  const windows = resolveWindows(visibleBeats, durationFrames, scene, fps);
  return visibleBeats.map((beat, index) => ({
    id: beat.id,
    startFrame: windows[index].start,
    endFrame: windows[index].end,
    targetIds: [...new Set(beat.targetIds)],
    ...(beat.label ? { label: beat.label } : {}),
    narrationText: beat.narrationText,
  }));
}
