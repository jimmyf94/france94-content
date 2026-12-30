import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { copySelection, pasteSelection } from './reel-clipboard.js';
import { getTimelineLayers, parseTimeline, removeTimelineLayer, timelineFrames } from './reel-timeline.js';

function draft() {
  const layer = { color:'#ffffff', y:900, size:80, start:10, end:45 };
  const clip = { name:'Run', inFrame:5, outFrame:65, sourceFrames:90, volume:0.6 };
  return parseTimeline({
    version:1,
    clips:[
      { ...clip, id:'a', assetId:randomUUID(), kind:'video', overlays:[
        { ...layer, id:'graphic', kind:'graphic', assetId:randomUUID(), text:'Dénia', enterFrames:5 },
      ] },
      { ...clip, id:'b', assetId:randomUUID(), kind:'image', overlays:[
        { ...layer, id:'text', kind:'text', text:'Ça coûte combien ?', font:'custom-'+randomUUID(),
          weight:700, italic:true, lineHeight:1.28, letterSpacing:1.5, wrap:true, boxWidth:750,
          outline:'#110044', outlineWidth:3, background:'#111111', backgroundOpacity:0.4 },
      ] },
    ],
    layers:[{ ...layer, id:'fade', kind:'gradient', text:'Gradient', start:0, end:85,
      gradient:{from:'#123456',to:'#FFFFFF',fromOpacity:0.75,toOpacity:0,direction:'up',extent:65} }],
    audio:[{ id:'sound', name:'Mix', assetId:randomUUID(), start:20, end:80,
      inFrame:25, sourceFrames:100, volume:0.3 }],
  });
}

test('pasting a shot in another splits the target and carries only attached layers', () => {
  const t = draft();
  const copy = copySelection(t,'b')!;
  const { timeline,selected,frame,truncated } = pasteSelection(t,copy,12);
  assert.equal(frame,12);
  assert.equal(truncated,false);
  assert.deepEqual(timeline.clips.map(c=>[c.kind,c.inFrame,c.outFrame]),[
    ['video',5,17],['image',5,65],['video',17,65],['image',5,65],
  ]);
  const added = timeline.clips[1]!;
  assert.equal(added.id,selected);
  assert.deepEqual(added,{ ...t.clips[1],id:selected,
    overlays:[{ ...t.clips[1]!.overlays[0],id:added.overlays[0]!.id }] });
  assert.notEqual(added.overlays[0]!.id,'text');
  assert.deepEqual(timeline.clips[0]!.overlays.map(o=>[o.start,o.end,o.enterFrames]),[[10,12,5]]);
  assert.deepEqual(timeline.clips[2]!.overlays.map(o=>[o.start,o.end,o.enterFrames]),[[0,33,3]]);
  assert.deepEqual(timeline.audio,t.audio);
  assert.deepEqual(timeline.layers,t.layers);
  assert.equal(timelineFrames(t),120);
  assert.equal(timelineFrames(timeline),180);
});

test('shot paste on cut, at zero or at the end preserves existing shots with no empty pieces', () => {
  const t = draft();
  const copy = copySelection(t,'a')!;
  for (const [at,slot] of [[0,0],[60,1],[120,2]] as const) {
    const { timeline,selected } = pasteSelection(t,copy,at);
    assert.equal(timeline.clips[slot]!.id,selected);
    assert.deepEqual(timeline.clips.filter(c=>c.id!==selected),t.clips);
    assert.deepEqual(timeline.clips[slot]!.overlays[0]!.assetId,t.clips[0]!.overlays[0]!.assetId);
  }
});

test('attached artwork and wrapped text paste across cuts as independent, styled layers', () => {
  const t = draft();
  for (const id of ['graphic','text']) {
    const copy = copySelection(t,id)!;
    const original = getTimelineLayers(t).find(o=>o.id===id)!;
    const { timeline, selected } = pasteSelection(removeTimelineLayer(t,id),copy,55);
    assert.deepEqual(timeline.layers!.at(-1),{ ...original,id:selected,start:55,end:90 });
    const again = pasteSelection(timeline,copy,119);
    assert.equal(again.truncated,true);
    assert.notEqual(again.selected,selected);
    assert.deepEqual(again.timeline.layers!.at(-1),{ ...original,id:again.selected,start:119,end:120 });
    assert.deepEqual(again.timeline.clips,timeline.clips);
  }
});

test('copied gradients remain independent of original and prior paste edits', () => {
  const t = draft();
  const copy = copySelection(t,'fade')!;
  t.layers![0]!.gradient!.fromOpacity = 0.1;
  const first = pasteSelection(t,copy,35);
  assert.equal(first.truncated,false);
  const fade = first.timeline.layers![1]!;
  assert.equal(fade.gradient!.fromOpacity,0.75);
  fade.gradient!.extent = 10;
  const second = pasteSelection(first.timeline,copy,60);
  assert.equal(second.timeline.layers![2]!.gradient!.extent,65);
  assert.equal(second.timeline.layers![2]!.end,120);
  assert.equal(second.truncated,true);
});

test('audio paste preserves its source in point, overlaps independently and trims at Reel end', () => {
  const t = draft();
  const copy = copySelection(t,'sound')!;
  const { timeline,selected,truncated } = pasteSelection(t,copy,70);
  assert.equal(truncated,true);
  assert.deepEqual(timeline.audio,[...t.audio,{ ...t.audio[0],id:selected,start:70,end:120 }]);
  assert.deepEqual(timeline.clips,t.clips);
  assert.deepEqual(timeline.layers,t.layers);
});

test('missing selections, invalid paste positions, duplicate IDs and edit limits never overwrite content', () => {
  const t = draft();
  assert.equal(copySelection(t,'missing'),null);
  const layer = copySelection(t,'fade')!;
  const shot = copySelection(t,'a')!;
  for (const frame of [-1,0.1,120,121]) assert.throws(()=>pasteSelection(t,layer,frame),/playhead/);
  assert.throws(()=>pasteSelection(t,layer,0,()=> 'a'),/Duplicate/);
  const full = { ...t, clips:[{ ...t.clips[0]!, inFrame:0, outFrame:3600, sourceFrames:3600 }] };
  assert.throws(()=>pasteSelection(full,shot,0),/2 minutes/);
  const clips = Array.from({length:39},(_,i)=>({ ...t.clips[0]!,id:'c'+i,overlays:[] }));
  assert.throws(()=>pasteSelection({...t,clips},shot,10),/40-shot/);
  assert.equal(pasteSelection({...t,clips},shot,60).timeline.clips.length,40);
  const audio = Array.from({length:48},(_,i)=>({...t.audio[0]!,id:'track'+i}));
  assert.throws(()=>pasteSelection({...t,audio},copySelection(t,'sound')!,0),/48/);
  assert.equal(t.layers!.length,1);
});
