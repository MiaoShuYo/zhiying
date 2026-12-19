import test from 'node:test';
import assert from 'node:assert/strict';
import { SceneSchema, getVisualBeatTimingDiagnostic, resolveVisualBeatTimeline } from '../src/index';

const base = (patch: Record<string, unknown> = {}) => SceneSchema.parse({
  id: 'v190-beats', type: 'title', title: '处理步骤', narration: '读取数据，然后返回结果。',
  duration: 4, audioDuration: 4,
  visualBeats: [
    { id: 'read', narrationText: '读取数据', targetIds: ['source'] },
    { id: 'return', narrationText: '返回结果', targetIds: ['output'] },
  ],
  ...patch,
});

test('visual beats align to word timings and convert seconds to frames', () => {
  const scene = base({ wordTimings: [
    { text: '先', start: 0, end: .2 },
    { text: '读取', start: .2, end: .5 },
    { text: '数据', start: .5, end: .8 },
    { text: '然后', start: .8, end: 1 },
    { text: '返回', start: 1, end: 1.4 },
    { text: '结果', start: 1.4, end: 1.7 },
  ] });
  const frames = resolveVisualBeatTimeline(scene, 30);
  assert.deepEqual(frames.map(({ id, startFrame, endFrame }) => ({ id, startFrame, endFrame })), [
    { id: 'read', startFrame: 6, endFrame: 24 },
    { id: 'return', startFrame: 30, endFrame: 120 },
  ]);
  assert.deepEqual(frames.map(frame => frame.targetIds), [['source'], ['output']]);
});

test('subtitle cues are used when word timings do not resolve the beat', () => {
  const scene = base({ subtitleCues: [
    { text: '读取数据', start: .75, end: 1.4 },
    { text: '返回结果', start: 2, end: 2.6 },
  ] });
  const frames = resolveVisualBeatTimeline(scene, 30);
  assert.deepEqual(frames.map(frame => [frame.startFrame, frame.endFrame]), [[23, 42], [60, 120]]);
});

test('missing or invalid timing falls back to ordered frame distribution, including visual-only beats', () => {
  const scene = base({ visualBeats: [
    { id: 'a', narrationText: '读取数据', targetIds: ['a'] },
    { id: 'b', narrationText: '', targetIds: ['b'], label: '额外图表步骤' },
    { id: 'c', narrationText: '返回结果', targetIds: ['c'] },
  ], wordTimings: [{ text: '无关词', start: 0, end: 1 }] });
  const frames = resolveVisualBeatTimeline(scene, 30);
  assert.deepEqual(frames.map(frame => [frame.startFrame, frame.endFrame]), [[0, 40], [40, 80], [80, 120]]);
  assert.equal(frames[1]!.narrationText, '');
  assert.equal(frames[1]!.label, '额外图表步骤');
  assert.ok(frames.every(frame => frame.startFrame >= 0 && frame.endFrame <= 120 && frame.endFrame > frame.startFrame));
});

test('regenerated TTS timing shifts frames without changing semantic beat data', () => {
  const original = base({ wordTimings: [
    { text: '读取', start: .2, end: .5 }, { text: '数据', start: .5, end: .8 },
    { text: '返回', start: 1, end: 1.4 }, { text: '结果', start: 1.4, end: 1.7 },
  ] });
  const newTimings = original.wordTimings!.map(item => ({ ...item, start: item.start + .5, end: item.end + .5 }));
  const regenerated = SceneSchema.parse({ ...original, wordTimings: newTimings });
  assert.deepEqual(regenerated.visualBeats, original.visualBeats);
  assert.equal(resolveVisualBeatTimeline(regenerated, 30)[0]!.startFrame, resolveVisualBeatTimeline(original, 30)[0]!.startFrame + 15);
  assert.deepEqual(original.wordTimings?.[0], { text: '读取', start: .2, end: .5 }, 'resolver is pure and does not mutate its input');
});

test('invalid fps safely defaults to 30 and windows remain monotonic within clip duration', () => {
  const frames = resolveVisualBeatTimeline(base(), Number.NaN);
  assert.equal(frames[0]!.endFrame, 60);
  assert.equal(frames[1]!.endFrame, 120);
  for (let index = 1; index < frames.length; index += 1) assert.ok(frames[index]!.startFrame >= frames[index - 1]!.endFrame);
});

test('each repeated narration uses its next full word or caption occurrence', () => {
  const visualBeats = ['a', 'b'].map(id => ({ id, narrationText: '重复一句', targetIds: [id] }));
  const timings = [{ text: '重复一句', start: .5, end: 1 }, { text: '重复一句', start: 2, end: 2.5 }];
  for (const source of ['wordTimings', 'subtitleCues'] as const) {
    const scene = base({ visualBeats, [source]: timings });
    assert.deepEqual(resolveVisualBeatTimeline(scene, 30).map(beat => beat.startFrame), [15, 60]);
    assert.equal(getVisualBeatTimingDiagnostic(scene).source, source);
    const incomplete = base({ visualBeats, [source]: timings.slice(0, 1) });
    assert.equal(getVisualBeatTimingDiagnostic(incomplete).source, 'mixed');
  }
});

test('caption alignment spans consecutive cues and rejects partial narration', () => {
  const subtitleCues = [
    { text: '先读取', start: .5, end: 1 },
    { text: '数据后继续', start: 1, end: 2 },
    { text: '返回结果', start: 2.5, end: 3 },
  ];
  const scene = base({ subtitleCues });
  assert.deepEqual(resolveVisualBeatTimeline(scene)[0], { id: 'read', startFrame: 15, endFrame: 60, targetIds: ['source'], narrationText: '读取数据' });
  assert.equal(getVisualBeatTimingDiagnostic(scene).source, 'subtitleCues');
  const incomplete = base({ subtitleCues: subtitleCues.slice(1) });
  assert.equal(getVisualBeatTimingDiagnostic(incomplete).source, 'mixed');
  assert.equal(resolveVisualBeatTimeline(incomplete)[0].startFrame, 0);
});

test('late matches reserve a frame per remaining beat, and clips with too few frames drop later beats', () => {
  const scene = base({
    visualBeats: ['a', 'b', 'c'].map(id => ({ id, narrationText: id, targetIds: [id] })),
    wordTimings: [{ text: 'a', start: 3.98, end: 4 }, { text: 'b', start: 3.98, end: 4 }, { text: 'c', start: 3.98, end: 4 }],
  });
  assert.deepEqual(resolveVisualBeatTimeline(scene, 30).map(beat => [beat.startFrame, beat.endFrame]), [[117, 118], [118, 119], [119, 120]]);
  assert.deepEqual(resolveVisualBeatTimeline(scene, .5).map(beat => beat.id), ['a', 'b']);
});

test('a manual duration supersedes a stale automatic extension', () => {
  const scene = base({ duration: 8, audioDuration: undefined, visualBeatTimingDiagnostic: {
    source: 'uniform-fallback', minimumDwellSeconds: 1.25, originalDurationSeconds: 3,
    effectiveDurationSeconds: 5, fallbackDurationExtended: true, extensionSeconds: 2,
  } });
  assert.equal(getVisualBeatTimingDiagnostic(scene).originalDurationSeconds, 8);
  assert.equal(resolveVisualBeatTimeline(scene).at(-1)?.endFrame, 240);
});
