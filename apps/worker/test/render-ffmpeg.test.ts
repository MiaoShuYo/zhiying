import test from 'node:test';
import assert from 'node:assert/strict';
import { boundedRenderFfmpegThreads } from '../src/render-ffmpeg';

test('the Remotion stitcher caps H.264 threads before its output target', () => {
  const args = ['-i', 'frames.mp4', '-c:v', 'libx264', '-crf', '16', 'out.mp4'];
  assert.deepEqual(boundedRenderFfmpegThreads({ type: 'stitcher', args }), [
    '-i', 'frames.mp4', '-c:v', 'libx264', '-crf', '16', '-threads:v', '2', 'out.mp4',
  ]);
});

test('the worker leaves Remotion pre-stitcher arguments unchanged because audio is mixed separately', () => {
  const args = ['-i', 'frames.mp4', '-f', 'image2pipe'];
  const result = boundedRenderFfmpegThreads({ type: 'pre-stitcher', args });
  assert.deepEqual(result, args);
  assert.equal(result, args, 'remotion pre-stitcher does not yet have the mixed audio stream');
});
