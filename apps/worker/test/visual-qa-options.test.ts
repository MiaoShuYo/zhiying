import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StoryboardSchema } from '@m2v/schema';
import { captureVisualQaPreflight, visualQaChromiumOptions, visualQaQualityPassed, visualQaShouldAuditSubtitles } from '../src/visual-qa';

test('visual QA selects SwiftShader only for an explicit CPU-only run', () => {
  assert.deepEqual(visualQaChromiumOptions(true), { gl: 'swiftshader' });
  assert.equal(visualQaChromiumOptions(false), undefined);
});

test('subtitle timing QA respects default-enabled settings and only skips explicit opt-out', () => {
  assert.equal(visualQaShouldAuditSubtitles({}), true, 'omitted subtitles use the renderer default');
  assert.equal(visualQaShouldAuditSubtitles({ subtitles: { enabled: true } }), true);
  assert.equal(visualQaShouldAuditSubtitles({ subtitles: { enabled: false } }), false);
});

test('visual QA passes quality only for a completed report with zero findings', () => {
  assert.equal(visualQaQualityPassed(true, 0), true, 'complete clean render passes');
  assert.equal(visualQaQualityPassed(false, 0), false, 'incomplete capture cannot pass even without findings');
  assert.equal(visualQaQualityPassed(true, 1), false, 'any finding fails quality');
});

test('cancelling preflight interrupts the active still and does not start another capture', async t => {
  const artifactDir = await mkdtemp(join(tmpdir(), 'm2v-qa-cancel-'));
  t.after(() => rm(artifactDir, { recursive: true, force: true }));
  const abort = new AbortController();
  const board = StoryboardSchema.parse({
    title: 'Cancellation', styleId: 'minimal-tech', scenes: [
      { id: 'one', type: 'title', narration: 'First scene', duration: 3 },
      { id: 'two', type: 'title', narration: 'Second scene', duration: 3 },
    ],
  });
  type CaptureInput = Parameters<typeof captureVisualQaPreflight>[0];
  let calls = 0;
  let interrupted = false;
  await assert.rejects(captureVisualQaPreflight({
    board, artifactDir, signal: abort.signal, fps: 30, serveUrl: 'fixture',
    composition: {} as CaptureInput['composition'], browser: {} as CaptureInput['browser'],
    log: async () => { assert.fail('cancellation is not a screenshot warning'); },
  }, async ({ cancelSignal }) => {
    calls += 1;
    assert.ok(cancelSignal);
    return new Promise((_, reject) => {
      cancelSignal(() => { interrupted = true; reject(new Error('still interrupted')); });
      abort.abort();
    });
  }), { name: 'AbortError' });
  assert.equal(interrupted, true);
  assert.equal(calls, 1);
});
