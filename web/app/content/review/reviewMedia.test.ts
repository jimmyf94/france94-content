import assert from 'node:assert/strict';
import test from 'node:test';

import { attachReviewVideo, needsReviewSources, reviewSourceUrl, visibleReviewSlide } from './reviewMedia';

const reel = { post_type: 'reel', reel_instructions: null };
const timeline = { ...reel, reel_instructions: { timeline: { shots: [] } } };
const mobile = { desktop: false, detailReady: true, showSources: false };
const desktop = { ...mobile, desktop: true };

test('mobile Reels only fetch source files when explicitly opened', () => {
  for (const candidate of [reel, timeline]) {
    assert.equal(needsReviewSources(candidate, mobile), false);
    assert.equal(needsReviewSources(candidate, { ...mobile, showSources: true }), true);
  }
  assert.equal(needsReviewSources({ ...reel, post_type: 'carousel' }, mobile), true);
});

test('desktop waits for Reel details before loading only the legacy source grid', () => {
  assert.equal(needsReviewSources(reel, { ...desktop, desktop: null }), false);
  assert.equal(needsReviewSources(reel, { ...desktop, detailReady: false }), false);
  assert.equal(needsReviewSources(timeline, desktop), false);
  assert.equal(needsReviewSources(reel, desktop), true);
});

test('stream the actual folder copy even if it matches an existing asset', () => {
  const file = { id: 'copy', sourceAssetId: 'original' };
  assert.equal(reviewSourceUrl(file, 'post', false), '/api/content-assets/original/preview');
  const copy = '/api/content-review/drive-file/copy?candidateId=post';
  assert.equal(reviewSourceUrl(file, 'post', true), copy);
  assert.equal(reviewSourceUrl({ id: 'copy' }, 'post', false), copy);
});

test('mobile overscroll always leaves a valid active media slide', () => {
  assert.equal(visibleReviewSlide(-250, 360, 3), 0);
  assert.equal(visibleReviewSlide(330, 360, 3), 1);
  assert.equal(visibleReviewSlide(999, 360, 3), 2);
  assert.equal(visibleReviewSlide(800, 0, 3), 0);
  assert.equal(visibleReviewSlide(800, 360, 0), 0);
});

function fakeVideo() {
  const attributes = new Map<string, string>();
  const calls: string[] = [];
  const node = Object.assign(new EventTarget(), {
    getAttribute: (name: string) => attributes.get(name) ?? null,
    setAttribute: (name: string, value: string) => attributes.set(name, value),
    removeAttribute: (name: string) => { attributes.delete(name); calls.push('remove ' + name); },
    pause: () => { calls.push('pause'); },
    load: () => { calls.push('load'); },
  });
  return { node: node as unknown as HTMLVideoElement, calls };
}

test('switching players pauses playback and releases the previous source without clearing the new ref', () => {
  const first = fakeVideo();
  const second = fakeVideo();
  const ref = { current: null as HTMLVideoElement | null };
  const detachFirst = attachReviewVideo(first.node, 'clip.mp4', ref);
  first.node.dispatchEvent(new Event('play'));
  const detachSecond = attachReviewVideo(second.node, 'other.mp4', ref);
  second.node.dispatchEvent(new Event('play'));
  assert.deepEqual(first.calls, ['pause']);
  detachFirst();
  assert.deepEqual(first.calls.slice(-3), ['pause', 'remove src', 'load']);
  assert.equal(first.node.getAttribute('src'), null);
  assert.equal(ref.current, second.node);
  first.node.dispatchEvent(new Event('play'));
  assert.deepEqual(second.calls, []);
  detachSecond();
  assert.equal(ref.current, null);
  const restore = attachReviewVideo(first.node, 'clip.mp4', ref);
  assert.equal(first.node.getAttribute('src'), 'clip.mp4');
  restore();
});
