import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { clipAt, clipFrames, parseTimeline, replaceShot, setClips, splitTimeline, timelineAssetIds,
  timelineFrames, trimTimeline, type ReelTimeline } from './reel-timeline.js';

function draft(): ReelTimeline {
  const full = { id: 'art', kind: 'graphic' as const, assetId: randomUUID(), text: 'Title',
    start: 0, end: 90, size: 70, color: '#ffffff', y: 1200 };
  return {
    version: 1,
    clips: [
      { id: 'a', assetId: randomUUID(), kind: 'video', name: 'First', inFrame: 10, outFrame: 100,
        sourceFrames: 120, volume: 0, overlays: [
          full, { ...full, id: 'detail', start: 30, end: 60, enterFrames: 4 },
        ] },
      { id: 'b', assetId: randomUUID(), kind: 'video', name: 'Second', inFrame: 2, outFrame: 32,
        sourceFrames: 60, volume: 0.5, overlays: [] },
    ],
    audio: [{ id: 'sound', assetId: randomUUID(), name: 'Mix', start: 10, end: 120,
      inFrame: 60, sourceFrames: 170, volume: 1 }],
  };
}

test('split uses exclusive out points, carries titles through the cut and preserves the audio clock', () => {
  const t = draft();
  const next = parseTimeline(splitTimeline(t, 32));
  assert.equal(timelineFrames(next), 120);
  assert.deepEqual(next.clips.map(c=>[c.inFrame, c.outFrame]), [[10,42],[42,100],[2,32]]);
  assert.equal(clipAt(next,31).index, 0);
  assert.equal(clipAt(next,32).index, 1);
  assert.equal(clipAt(next,90).local, 0);
  assert.equal(clipAt(next,32).item.overlays[1]?.enterFrames, 2);
  assert.deepEqual(next.clips.map(c=>c.overlays.map(o=>[o.start,o.end])), [[[0,32],[30,32]],[[0,58],[0,28]],[]]);
  assert.deepEqual(next.audio,t.audio);
  assert.deepEqual(timelineAssetIds(next),timelineAssetIds(t));
  assert.equal(t.clips.length,2);
  for(const frame of [0,90,120]) assert.equal(splitTimeline(t,frame),t);
});

test('trim keeps edge layers pinned and never extends past the source', () => {
  const t = draft();
  const extended = parseTimeline(trimTimeline(trimTimeline(t,'a','in',-100),'a','out',500));
  assert.deepEqual(extended.clips[0]!.overlays.map(o=>[o.start,o.end]), [[0,120],[40,70]]);
  assert.equal(extended.clips[0]!.inFrame,0);
  const shortened = parseTimeline(trimTimeline(t,'a','in',65));
  assert.equal(shortened.clips[0]!.overlays.length,1);
  assert.equal(shortened.audio[0]!.end,55);
  assert.equal(clipFrames(trimTimeline(t,'a','out',-500).clips[0]!),1);
});

test('a swap retains layer IDs, edit length and volume unless the replacement runs short', () => {
  const t = draft();
  const source = { assetId:randomUUID(), name:'Replacement', kind:'video' as const, sourceFrames:145 };
  const replaced = parseTimeline(replaceShot(t,'a',source));
  assert.deepEqual(replaced.clips[0]!.overlays,t.clips[0]!.overlays);
  assert.equal(replaced.clips[0]!.inFrame,0);
  assert.equal(replaced.clips[0]!.volume,0);
  assert.equal(timelineFrames(replaced),120);
  const shorter = parseTimeline(replaceShot(t,'a',{ ...source, sourceFrames:22 }));
  assert.equal(timelineFrames(shorter),52);
  assert.equal(shorter.clips[0]!.overlays.length,1);
  assert.equal(shorter.audio[0]!.end,52);
  assert.throws(()=>replaceShot(t,'a',{ ...source, kind:'audio' }));
});

test('reordering carries graphics, removing a shot truncates the audio at the new end', () => {
  const t = draft();
  const moved = parseTimeline(setClips(t,[...t.clips].reverse()));
  assert.deepEqual(moved.clips[1],t.clips[0]);
  assert.deepEqual(moved.audio,t.audio);
  const cut = parseTimeline(setClips(moved,[moved.clips[0]!]));
  assert.equal(cut.audio[0]!.end,30);
  assert.equal(trimTimeline(cut,'b','out',-29).audio.length,0);
  assert.equal(setClips(cut,[]),cut);
});

test('validation rejects overlapping IDs and out-of-bounds inputs', () => {
  const t = draft();
  assert.throws(()=>parseTimeline({...t,clips:[]}));
  assert.throws(()=>parseTimeline({...t,clips:[t.clips[0],t.clips[0]]}),/Duplicate/);
  assert.throws(()=>parseTimeline({...t,clips:[{...t.clips[0],outFrame:3602,inFrame:0,sourceFrames:4000}]}),/2 minutes/);
  assert.throws(()=>parseTimeline({...t,audio:[{...t.audio[0],end:121}]}),/Audio/);
  assert.throws(()=>parseTimeline({...t,clips:[{...t.clips[0],inFrame:11}]}),/Title/);
  assert.throws(()=>parseTimeline({...t,clips:[{...t.clips[0],inFrame:1.5}]}));
});
