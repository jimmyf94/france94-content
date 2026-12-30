import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { SupabaseClient } from '@supabase/supabase-js';
import { parseTimeline } from '@fr94/reel-timeline';
import { asTimelineAsset, checkTimelineSources, timelineAssets, validateTimelineAssets } from './timeline-assets';

const row = (mime_type:string) => ({
  id:randomUUID(), drive_file_id:randomUUID(), status:'processed', mime_type, duration_seconds:4,
  candidate_eligibility:'manual_only',
});
const first=row('video/mp4'), stats=row('video/webm'), audio=row('audio/mp4');
const t=parseTimeline({
  version:1,
  clips:[{id:'a',kind:'video',name:'Shot',assetId:first.id,inFrame:0,outFrame:90,
    sourceFrames:120,volume:0.6,overlays:[]}],
  layers:[stats,first].map((item,i)=>({
    id:'video'+i,kind:'video',text:'Overlay',assetId:item.id,start:0,end:90,color:'#ffffff',size:80,y:900,
    video:{inFrame:30,sourceFrames:120,x:540,y:960,scale:0.75,opacity:1,volume:0},
  })),
  audio:[{id:'audio',assetId:audio.id,name:'Mix',start:0,end:90,inFrame:20,sourceFrames:120,volume:1}],
});

test('checking a multi-track draft returns aligned source IDs from one read without exposing Drive in the picker',async()=>{
  const calls:string[][]=[];
  const db={from:()=>({select:()=>({in:(_column:string,ids:string[])=>{
    calls.push(ids);
    return {data:[audio,stats,first],error:null};
  }})})} as unknown as SupabaseClient;
  const result=await checkTimelineSources(db,t);
  assert.deepEqual(result,{
    source_asset_ids:[first.id,stats.id,audio.id],
    source_drive_file_ids:[first.drive_file_id,stats.drive_file_id,audio.drive_file_id],
  });
  assert.deepEqual(calls,[[first.id,stats.id,audio.id]]);
  const picker=await timelineAssets(db,result.source_asset_ids);
  assert.equal(picker.get(stats.id)?.mimeType,'video/webm');
  for (const r of [first,stats,audio]) {
    assert.ok(!JSON.stringify(picker.get(r.id)).includes(r.drive_file_id));
  }
});

test('video overlays require an eligible video whose actual duration matches the saved source',()=>{
  const map=new Map([first,stats,audio].map(r=>[r.id,asTimelineAsset(r)!]));
  validateTimelineAssets(t,map);
  const overlay=map.get(stats.id)!;
  for (const sourceFrames of [119,121]) {
    map.set(stats.id,{...overlay,sourceFrames});
    assert.throws(()=>validateTimelineAssets(t,map),/length changed/);
  }
  map.set(stats.id,{...overlay,kind:'image'});
  assert.throws(()=>validateTimelineAssets(t,map),/wrong type/);
  map.delete(stats.id);
  assert.throws(()=>validateTimelineAssets(t,map),/unavailable/);
});
