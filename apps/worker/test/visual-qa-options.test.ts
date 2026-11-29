import test from 'node:test';
import assert from 'node:assert/strict';
import { visualQaChromiumOptions, visualQaQualityPassed, visualQaShouldAuditSubtitles } from '../src/visual-qa';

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
