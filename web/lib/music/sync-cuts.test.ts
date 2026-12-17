import assert from 'node:assert/strict';
import test from 'node:test';
import { videoPlan, type WeeklyVideo } from '../../../scripts/lib/weekly-reel-plan';
import { syncCuts, weeklyCuts } from './sync-cuts';

const original = [13, 26, 52, 104, 129, 155, 194, 207, 259, 285, 311, 363, 388];
const grid = { bpm: 120, phase: 0, start: 0 };

test('Classic boundaries match the 466-frame weekly master and all supported worker durations', () => {
  assert.deepEqual(weeklyCuts(466), original);
  assert.deepEqual(syncCuts(original, 466, { ...grid, bpm: 139 }), original);
  const video: WeeklyVideo = {
    id: 'a', video_key: 'a', drive_file_id: 'a', checksum: null, media_type: 'video', activity: 'run',
    shot_day: '2026-12-09', duration_seconds: 24, video_width: 1080, video_height: 1920,
    quality_score: 7, visual_summary: null,
  };
  for (let seconds = 1; seconds <= 45; seconds++) {
    const plan = videoPlan([video], [], seconds);
    let frame = 0;
    const cuts = plan.shots.slice(0, -1).map(shot => frame += shot.frames);
    assert.deepEqual(weeklyCuts(plan.frames), cuts);
  }
});

test('absolute excerpt time and detected phase both affect cuts without changing the source', () => {
  const input = [32, 63, 90];
  assert.deepEqual(syncCuts(input, 120, grid), [30, 60, 90]);
  const shift = { ...grid, phase: .2, start: 31.1 };
  assert.deepEqual(syncCuts(input, 120, shift), [33, 63, 93]);
  assert.deepEqual(syncCuts(input, 120, { ...shift, start: 31.6 }), [33, 63, 93]);
  assert.deepEqual(syncCuts(input, 120, { ...shift, start: 31.3 }), [27, 57, 87]);
  assert.deepEqual(input, [32, 63, 90]);
});

test('120 BPM recut uses full beats where possible and a half beat to keep the middle shots natural', () => {
  const cuts = syncCuts(original, 466, grid);
  assert.equal(cuts.filter(frame => frame % 15 === 0).length, 12);
  assert.ok(cuts.every(frame => [0, 7, 8].includes(frame % 15)));
  assert.equal(cuts.at(-1), 390);
  assert.notDeepEqual(cuts, original);
});

test('wide tempo and phase changes maintain bounded playback speed including the final tally', () => {
  for (const bpm of [40, 67, 87.6, 105, 120, 139, 158.7, 180, 240]) {
    for (let n = 0; n < 16; n++) {
      const start = 10 + n / 16 * 60 / bpm;
      const phase = .07;
      const cuts = syncCuts(original, 466, { bpm, start, phase });
      assert.equal(cuts.length, original.length);
      let beats = 0;
      for (const [i, cut] of [...cuts, 466].entries()) {
        const from = original[i] ?? 466;
        const ratio = (cut - (cuts[i - 1] ?? 0)) / (from - (original[i - 1] ?? 0));
        assert.ok(Math.abs(from - cut) <= 8 && ratio >= 1 / 1.4 && ratio <= 1.4);
        const beat = ((start - phase) * 30 + cut) * bpm / 1800;
        if (i < cuts.length && Math.abs(beat - Math.round(beat)) * 1800 / bpm <= .50001) beats++;
      }
      if (bpm >= 120) assert.ok(beats >= 8, `${bpm} BPM at ${start}s only matched ${beats} beats`);
    }
  }
});

test('no cuts and densely packed cuts have a safe, deterministic fallback', () => {
  assert.deepEqual(syncCuts([], 466, grid), []);
  const dense = Array.from({ length: 60 }, (_, i) => i + 1);
  assert.deepEqual(syncCuts(dense, 61, grid), dense);
});

test('rejects invalid grids, unsupported renders and malformed cut orders', () => {
  for (const n of [NaN, Infinity, -1, 0, 1, 465, 466.2, 467, 4660]) assert.throws(() => weeklyCuts(n), /Invalid/);
  for (const patch of [{ bpm: 0 }, { bpm: Infinity }, { bpm: NaN }, { phase: -.1 }, { phase: 2 },
    { start: -1 }, { start: NaN }]) assert.throws(() => syncCuts(original, 466, { ...grid, ...patch }), /Invalid/);
  for (const cuts of [[1, 1], [1, 5, 3], [0], [1.2], [NaN], [Infinity], [-1], [466], [500]]) {
    assert.throws(() => syncCuts(cuts, 466, grid), /Invalid/);
  }
  assert.throws(() => syncCuts([], 0, grid), /Invalid/);
});
