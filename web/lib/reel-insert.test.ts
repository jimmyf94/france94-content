import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { newReelTimeline } from './new-reel';
import { changeVideoOrder, insertMedia } from './reel-insert';
import { projectTimelineLayers, type TimelineSource } from '@fr94/reel-timeline';

const asset=(name:string,kind:TimelineSource['kind']='video',sourceFrames=300):TimelineSource=>
  ({assetId:randomUUID(),name,kind,sourceFrames});

test('one mixed drop keeps shots in order and aligns video, audio and graphics at the cursor',()=>{
  const base=newReelTimeline([asset('start'),asset('end')]);
  const {timeline,selected,frame}=insertMedia(base,[
    {role:'shot',source:asset('ride')},{role:'shot',source:asset('hill','image')},
    {role:'audio',source:asset('sound','audio')},{role:'graphic',source:asset('stat','image')},
    {role:'video',source:asset('recap.webm')},
  ],0,276);
  assert.deepEqual(timeline.clips.map(c=>[c.name,c.outFrame]),[['start',300],['ride',150],['hill',90],['end',300]]);
  assert.equal(base.clips.length,2);
  assert.equal(frame,276);
  assert.equal(timeline.audio[0].start,276);
  assert.equal(timeline.layers![0].end,300);
  const overlay=timeline.layers![1];
  assert.equal(overlay.id,selected);
  assert.equal(overlay.start,276);
  assert.equal(overlay.end,576);
  assert.equal(overlay.video!.volume,0);
  assert.equal(projectTimelineLayers(timeline).clips[1].overlays[0].video!.inFrame,24);
});

test('video order moves independently of graphics and the main footage',()=>{
  const {timeline,selected}=insertMedia(newReelTimeline([asset('main')]),[
    {role:'video',source:asset('side')},{role:'graphic',source:asset('logo','image')},
    {role:'video',source:asset('stats')},
  ],0,0);
  const moved=changeVideoOrder(timeline,selected,-1);
  assert.deepEqual(projectTimelineLayers(moved).clips[0].overlays.map(o=>o.text),['stats','side','logo']);
  assert.deepEqual(changeVideoOrder(moved,selected,1),timeline);
  assert.equal(changeVideoOrder(moved,selected,-1),moved);
});

test('invalid batches fail atomically with no partial changes',()=>{
  const base=newReelTimeline([asset('full','video',3600)]);
  assert.throws(()=>insertMedia(base,[{role:'shot',source:asset('extra')}],0,1),/Trim/);
  assert.throws(()=>insertMedia(base,[{role:'video',source:asset('wrong','image')}],0,1),/track/);
  assert.equal(base.clips.length,1);
  assert.equal(base.layers,undefined);
});
