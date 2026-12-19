import assert from 'node:assert/strict';
import test from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { SceneSchema, StoryboardSchema, subtitleCues } from '@m2v/schema';
import { CaptionTimeline } from '../src/components/caption-editor';

test('portrait caption editor groups automatically generated cues at the project font size', () => {
  const scene = SceneSchema.parse({
    id: 'portrait', type: 'title', duration: 4,
    narration: '检查缓存一致性过程中的所有主要步骤与对应边界条件并记录每次观察到的结果。',
  });
  const count = (fontSize: number) => {
    const storyboard = StoryboardSchema.parse({ title: 'Portrait', styleId: 'minimal-tech', aspectRatio: '9:16', subtitles: { fontSize }, scenes: [scene] });
    const html = renderToStaticMarkup(<CaptionTimeline scene={scene} portrait fontSize={fontSize} disabled={false} onChange={() => {}} />);
    const editorCount = [...html.matchAll(/class="caption-row(?: |")/g)].length;
    assert.equal(editorCount, subtitleCues(storyboard).length);
    return editorCount;
  };
  assert.ok(count(72) > count(30));
});
