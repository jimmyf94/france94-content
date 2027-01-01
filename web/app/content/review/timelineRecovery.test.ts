import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { parseTimeline } from '@fr94/reel-timeline';
import { readRecovery, recoveryData } from './timelineRecovery';

const timeline = parseTimeline({version:1,clips:[{id:'one',assetId:randomUUID(),name:'shot',kind:'video',
  inFrame:0,outFrame:45,sourceFrames:100,volume:1,overlays:[]}],audio:[]});
const saved = {revision:randomUUID(),timeline};
const edit = {timeline:structuredClone(timeline),frame:12};
edit.timeline.clips[0].outFrame=33;
test('recover only the unsaved timeline based on the same saved revision',()=>{
  const raw=recoveryData(saved,{...edit,media:'private media URL'} as typeof edit);
  assert.ok(!raw.includes('private media URL'));
  assert.deepEqual(readRecovery(raw,saved),edit);
  assert.equal(readRecovery(raw,{...saved,revision:randomUUID()}),null);
  assert.equal(readRecovery(raw,{...saved,timeline:edit.timeline}),null);
  assert.equal(readRecovery('broken',saved),null);
  assert.equal(readRecovery(JSON.stringify({...JSON.parse(raw),at:1}),saved),null);
  assert.equal(readRecovery(JSON.stringify({...JSON.parse(raw),timeline:{}}),saved),null);
});
test('legacy cuts only restore over an identical original',()=>{
  const legacy={timeline,revision:null};
  const raw=recoveryData(legacy,edit);
  assert.deepEqual(readRecovery(raw,legacy),edit);
  const updated=structuredClone(timeline);
  updated.clips[0].inFrame=1;
  assert.equal(readRecovery(raw,{...legacy,timeline:updated}),null);
});
