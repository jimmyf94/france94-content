import assert from 'node:assert/strict';
import test from 'node:test';
import { weeklyReelPlan, type WeeklyMedia } from './weekly-reel-plan.js';

const stackFrames = 217;
function photo(id: string, patch: Partial<WeeklyMedia> = {}): WeeklyMedia {
  return {
    id, drive_file_id: id, checksum: null, shot_day: '2026-12-10', media_type: 'image', activity: 'swim',
    duration_seconds: null, video_width: null, video_height: null, quality_score: 7, human_score: 7,
    publish_recommendation: 'publish_now', suggested_title: null, visual_summary: null, ...patch,
  };
}
function video(id: string, seconds: number, patch: Partial<WeeklyMedia> = {}) {
  return photo(id, { media_type: 'video', activity: 'run', duration_seconds: seconds,
    video_width: 1080, video_height: 1920, ...patch });
}

test('opens on action, cuts on half-second beats and keeps a clean continuous passage under the exact Stack', () => {
  const sources = [
    video('trainer', 4, { activity: 'bike', visual_summary: 'Family cheering' }),
    photo('pool'), video('run', 30), video('branded', 14, { visual_summary: 'Strava stats overlay' }),
  ];
  const excerpts = [
    { content_asset_id: 'run', start_sec: 0, end_sec: 10, visual_summary: 'Strava overlay' },
    { content_asset_id: 'run', start_sec: 11, end_sec: 19, visual_summary: 'Forward POV of the road' },
    { content_asset_id: 'run', start_sec: 22, end_sec: 30, visual_summary: 'Selfie' },
  ];
  const shots = weeklyReelPlan(sources, excerpts, stackFrames);
  assert.equal(shots[0].asset.id, 'trainer');
  assert.deepEqual(new Set(shots.map(s => s.asset.activity)), new Set(['bike', 'swim', 'run']));
  assert.ok(shots.every(s => s.asset.id !== 'branded'));
  for (const s of shots.slice(0, -1)) {
    assert.ok(s.frames > 0 && s.frames % 15 === 0);
    if (s.asset.id === 'run') assert.ok(s.offset >= 22 && s.offset + s.frames / 30 <= 30);
  }
  const closing = shots.at(-1)!;
  assert.equal(closing.asset.id, 'run');
  assert.equal(closing.frames, stackFrames);
  assert.ok(closing.offset >= 11 && closing.offset + closing.frames / 30 <= 19);
});

test('short clips never stretch to cover the animation when a still is available', () => {
  const shots = weeklyReelPlan([video('a', 1.4), video('b', 2), photo('c')], [], stackFrames);
  assert.equal(shots.at(-1)!.asset.id, 'c');
  for (const s of shots.slice(0, -1)) assert.ok(s.offset + s.frames / 30 <= s.asset.duration_seconds!);
  assert.throws(() => weeklyReelPlan([video('a', 2), video('b', 3), video('c', 4)], [], stackFrames), /continuous/);
});

test('sparse weeks can reuse a pose but still require three distinct files', () => {
  const portraits = ['a', 'b', 'c'].map(id => photo(id, { visual_summary: 'Pool selfie' }));
  assert.equal(new Set(weeklyReelPlan(portraits, [], stackFrames).map(s => s.asset.id)).size, 3);
  const copies = [photo('a', { checksum: 'same' }), photo('b', { checksum: 'same' }),
    photo('c'), photo('d', { drive_file_id: 'c' })];
  assert.throws(() => weeklyReelPlan(copies, [], stackFrames), /distinct/);
});

test('busy weeks stay within seven montage cuts and a closing shot', () => {
  const sources = Array.from({ length: 12 }, (_, i) => photo(String(i)));
  const shots = weeklyReelPlan(sources, [], stackFrames);
  assert.equal(shots.length, 8);
  assert.equal(new Set(shots.map(s => s.asset.id)).size, shots.length);
});

test('avoid two similar pool shots from the same session and repeated Drive files', () => {
  const view = { suggested_title: 'Pool lanes' };
  const assets = [photo('a', view), photo('b', view), photo('c', { checksum: 'hash' }),
    photo('d', { drive_file_id: 'c' }), video('e', 10, { visual_summary: 'road POV' })];
  const shots = weeklyReelPlan(assets, [], stackFrames);
  assert.deepEqual(shots.map(s => s.asset.id).sort(), ['a','c','e']);
});
