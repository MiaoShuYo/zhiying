import test from 'node:test';
import assert from 'node:assert/strict';
import { MotionActionSchema, SceneSchema, VisualPlanSchema } from '@m2v/schema';
import { animatedNumberValue, motionStyleForTarget } from '../src/motion';

const beats = [
  { id: 'beat-1', narrationText: '第一季度', targetIds: ['chart-1', 'chart-value-1'] },
  { id: 'beat-2', narrationText: '第二季度', targetIds: ['chart-2', 'chart-value-2'] },
];

function chartScene(action?: unknown) {
  return SceneSchema.parse({
    id: 'v190-motion-chart', type: 'chart', title: '季度活跃用户', narration: '第一季度为 120 万，第二季度为 150 万。',
    duration: 4, audioDuration: 4,
    visual: { data: [{ label: '第一季度', value: 120 }, { label: '第二季度', value: 150 }] },
    visualBeats: beats,
    visualPlan: VisualPlanSchema.parse({ templateId: 'chart', beats, motionPresets: action ? [action] : [] }),
  });
}

test('motion style is a deterministic frame-only mapping for whitelisted actions', () => {
  const actions = ['reveal', 'stagger', 'focus-dim', 'highlight', 'number-count', 'bar-grow', 'line-draw', 'arrow-flow', 'group-expand', 'morph-lite', 'annotation'];
  for (const action of actions) {
    const preset = MotionActionSchema.parse({ targetId: 'chart-1', beatRef: 'beat-1', durationPolicy: 'beat', action });
    const scene = chartScene(preset);
    const first = motionStyleForTarget({ targetId: 'chart-1', scene, frame: 12, fps: 30 });
    const second = motionStyleForTarget({ targetId: 'chart-1', scene, frame: 12, fps: 30 });
    assert.deepEqual(first, second, action);
    assert.ok(typeof first === 'object', action);
  }
});

test('reveal progresses smoothly and reduced motion returns a stable static style', () => {
  const scene = chartScene({ targetId: 'chart-1', beatRef: 'beat-1', durationPolicy: 'fixed', durationFrames: 30, action: 'reveal', parameters: { direction: 'up' } });
  const start = motionStyleForTarget({ targetId: 'chart-1', scene, frame: 0, fps: 30 });
  const middle = motionStyleForTarget({ targetId: 'chart-1', scene, frame: 15, fps: 30 });
  const end = motionStyleForTarget({ targetId: 'chart-1', scene, frame: 30, fps: 30 });
  assert.equal(start.opacity, 0);
  assert.ok(Number(middle.opacity) > 0 && Number(middle.opacity) < 1);
  assert.equal(end.opacity, 1);
  assert.deepEqual(motionStyleForTarget({ targetId: 'chart-1', scene, frame: 15, fps: 30, reducedMotion: true }), {});
});

test('target focus follows the narrated beat and dims inactive objects', () => {
  const scene = chartScene();
  assert.deepEqual(motionStyleForTarget({ targetId: 'chart-2', scene, frame: 0, fps: 30 }), { opacity: .12 });
  assert.deepEqual(motionStyleForTarget({ targetId: 'chart-2', scene, frame: 60, fps: 30 }), { opacity: 1 });
  assert.deepEqual(motionStyleForTarget({ targetId: 'chart-1', scene, frame: 90, fps: 30 }), { opacity: .52 });
});

test('focus-dim eases from its dim start through the beat midpoint to full focus', () => {
  for (const dimOpacity of [.2, .7]) {
    const scene = chartScene({
      targetId: 'chart-2', beatRef: 'beat-2', durationPolicy: 'beat', action: 'focus-dim',
      easingPreset: 'linear', reducedMotionFallback: 'static', parameters: { dimOpacity },
    });
    const at = (frame: number) => motionStyleForTarget({ targetId: 'chart-2', scene, frame, fps: 30 }).opacity;
    assert.equal(at(59), dimOpacity);
    assert.equal(at(60), dimOpacity);
    assert.ok(Math.abs(Number(at(90)) - (dimOpacity + (1 - dimOpacity) * 30 / 59)) < 1e-12);
    assert.equal(at(119), 1);
    assert.deepEqual(motionStyleForTarget({ targetId: 'chart-2', scene, frame: 90, fps: 30, reducedMotion: true }), {});
  }
});

test('number-count displays the final value with reduced motion and animates the numeric range', () => {
  const scene = chartScene({ targetId: 'chart-value-1', beatRef: 'beat-1', durationPolicy: 'beat', action: 'number-count', parameters: { decimals: 1 } });
  assert.equal(animatedNumberValue({ targetId: 'chart-value-1', value: 120, scene, frame: 0, fps: 30 }), '0.0');
  assert.equal(animatedNumberValue({ targetId: 'chart-value-1', value: 120, scene, frame: 30, fps: 30 }), '91.0');
  assert.equal(animatedNumberValue({ targetId: 'chart-value-1', value: 120, scene, frame: 59, fps: 30 }), '120.0');
  assert.equal(animatedNumberValue({ targetId: 'chart-value-1', value: 120, scene, frame: 0, fps: 30, reducedMotion: true }), '120');
});

test('reveal and stagger delays postpone the first visible frame', () => {
  for (const action of ['reveal', 'stagger'] as const) {
    const at = (delay: number, frame: number) => {
      const scene = chartScene({ targetId: 'chart-1', beatRef: 'beat-1', action, durationPolicy: 'beat', easingPreset: 'linear',
        parameters: action === 'reveal' ? { staggerFrames: delay } : { delayFrames: delay } });
      return motionStyleForTarget({ targetId: 'chart-1', scene, frame, fps: 30 }).opacity ?? -1;
    };
    assert.ok(Number(at(0, 5)) > 0);
    assert.equal(at(10, 9), 0);
    assert.equal(at(10, 10), 0);
    assert.ok(Number(at(10, 11)) > 0);
    assert.equal(at(10, 59), 1);
  }
});

test('later actions do not mask earlier beats and compatible effects compose', () => {
  const targetId = 'chart-1';
  const raw = chartScene();
  const scene = SceneSchema.parse({ ...raw, visualPlan: { ...raw.visualPlan, motionPresets: [
    { targetId, beatRef: 'beat-2', action: 'highlight', durationPolicy: 'beat' },
    { targetId, beatRef: 'beat-1', action: 'reveal', durationPolicy: 'beat' },
  ] } });
  const at = (frame: number) => motionStyleForTarget({ targetId, scene, frame, fps: 30 });
  assert.equal(at(0).opacity, 0);
  assert.equal(at(15).filter, undefined);
  assert.equal(at(90).opacity, 1);
  assert.match(at(90).transform ?? '', /translateY.*scale/);
  assert.match(at(90).filter ?? '', /^brightness/);
});

test('a chart action clipped by scene end reaches its terminal state on the last rendered frame', () => {
  const numberTarget = 'chart-value-2';
  const numberScene = chartScene({ targetId: numberTarget, beatRef: 'beat-2', action: 'number-count',
    durationPolicy: 'fixed', durationFrames: 100, easingPreset: 'linear' });
  assert.equal(animatedNumberValue({ targetId: numberTarget, value: 150, scene: numberScene, frame: 119, fps: 30 }), '150');
  const targetId = 'chart-2';
  for (const [action, property, terminal] of [
    ['bar-grow', 'transform', 'scaleY(1)'], ['line-draw', 'clipPath', 'inset(0 0% 0 0)'],
  ] as const) {
    const scene = chartScene({ targetId, beatRef: 'beat-2', action, durationPolicy: 'fixed', durationFrames: 100 });
    const at = (frame: number) => motionStyleForTarget({ targetId, scene, frame, fps: 30 })[property];
    assert.notEqual(at(90), terminal);
    assert.equal(at(119), terminal);
  }
});

test('malformed animation data falls back to visible static content and the final number', () => {
  const revealScene = chartScene();
  const malformedReveal = {
    ...revealScene,
    visualPlan: {
      ...revealScene.visualPlan!,
      motionPresets: [{ targetId: 'chart-1', beatRef: 'beat-1', durationPolicy: 'beat', action: 'reveal', parameters: null }],
    },
  } as unknown as typeof revealScene;
  assert.deepEqual(
    motionStyleForTarget({ targetId: 'chart-1', scene: malformedReveal, frame: 12, fps: 30 }),
    {},
    'an invalid action leaves the target at its ordinary static style',
  );

  const numberScene = chartScene();
  const malformedNumber = {
    ...numberScene,
    visualPlan: {
      ...numberScene.visualPlan!,
      motionPresets: [{ targetId: 'chart-value-1', beatRef: 'beat-1', durationPolicy: 'beat', action: 'number-count', parameters: { decimals: 101 } }],
    },
  } as unknown as typeof numberScene;
  assert.equal(
    animatedNumberValue({ targetId: 'chart-value-1', value: 120, scene: malformedNumber, frame: 12, fps: 30 }),
    (120).toLocaleString(),
    'a formatting failure returns the complete static value',
  );
});
