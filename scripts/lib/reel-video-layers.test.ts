import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { copySelection, pasteSelection } from './reel-clipboard.js';
import { DEFAULT_GRADIENT } from './reel-gradient.js';
import { applyPreset, makePreset } from './reel-presets.js';
import {
  editTimelineLayer, getTimelineLayers, layerDeltaLimits, parseTimeline, projectTimelineLayers, replaceShot,
  setClips, splitSelection, splitTimeline, timelineAssetIds, trimTimeline, updateTimelineLayer,
  type TimelineOverlay,
} from './reel-timeline.js';

function draft() {
  const clip = { kind:'video', name:'Run', inFrame:10, outFrame:50, sourceFrames:90, volume:1, overlays:[] };
  const cue = { color:'#ffffff', y:900, size:80, start:10, end:100 };
  const video = { inFrame:5, sourceFrames:101, x:270, y:720, scale:0.5, volume:0.4, opacity:0.8 };
  return parseTimeline({
    version:1, audio:[],
    clips:[
      { ...clip, id:'a', assetId:randomUUID(), transform:{x:450,y:890,scale:1.75,fit:'contain'} },
      { ...clip, id:'b', assetId:randomUUID(), overlays:[
        { ...cue, id:'caption', kind:'text', text:'Start', start:0, end:40 },
      ] },
      { ...clip, id:'c', assetId:randomUUID(), kind:'image', transform:{x:0,y:1920,scale:0.1} },
    ],
    layers:[
      { ...cue, id:'logo', kind:'graphic', text:'Logo', assetId:randomUUID() },
      { ...cue, id:'webm', kind:'video', text:'Stats', assetId:randomUUID(), video },
      { ...cue, id:'shade', kind:'gradient', text:'Fade', gradient:DEFAULT_GRADIENT },
      { ...cue, id:'pip', kind:'video', text:'View', assetId:randomUUID(), start:50,
        video:{...video, volume:0, opacity:1, scale:3, inFrame:0} },
    ],
  });
}

test('spanning video layers play continuously across cuts beneath gradients and graphics', () => {
  const t = draft();
  const before = structuredClone(t);
  const view = projectTimelineLayers(t);
  assert.deepEqual(view.clips.map(c=>c.overlays.map(o=>o.id)),[
    ['webm','shade','logo'],['webm','pip','shade','caption','logo'],['webm','pip','shade','logo'],
  ]);
  assert.deepEqual(view.clips.map(c=>c.overlays.filter(o=>o.video).map(o=>[o.start,o.end,o.video!.inFrame])),[
    [[10,40,5]], [[0,40,35],[10,40,0]], [[0,20,75],[0,20,30]],
  ]);
  assert.deepEqual(new Set(timelineAssetIds(view)),new Set(timelineAssetIds(t)));
  assert.deepEqual(t,before);
});

test('moving and trimming a video respect both source and timeline boundaries', () => {
  const t = draft();
  const original = t.layers![1]!;
  assert.deepEqual(layerDeltaLimits(t,'webm','in'),{min:-5,max:89});
  assert.deepEqual(layerDeltaLimits(t,'webm','out'),{min:-89,max:6});
  const next = parseTimeline(editTimelineLayer(t,'webm','in',20));
  assert.deepEqual(next.layers![1],{...original,start:30,video:{...original.video,inFrame:25}});
  const moved = parseTimeline(editTimelineLayer(next,'webm','move',-300));
  assert.deepEqual(moved.layers![1],{...next.layers![1],start:0,end:70});
  const tail = parseTimeline(editTimelineLayer(moved,'webm','out',500));
  assert.deepEqual(tail.layers![1],{...moved.layers![1],end:76});
  const trimmed = parseTimeline(editTimelineLayer(t,'webm','in',-100));
  assert.equal(trimmed.layers![1]!.start,5);
  assert.equal(trimmed.layers![1]!.video!.inFrame,0);
  const slipped = updateTimelineLayer(t,{...original,video:{...original.video!,inFrame:11}});
  assert.equal(parseTimeline(slipped).layers![1]!.video!.inFrame,11);
  assert.throws(()=>parseTimeline(updateTimelineLayer(t,{...original,video:{...original.video!,inFrame:12}})),/source/);
  assert.deepEqual(setClips(t,t.clips.slice(0,1)).layers!.map(o=>[o.id,o.end]),[['logo',40],['webm',40],['shade',40]]);
  assert.deepEqual(next.clips,t.clips);
});

test('splitting a video advances only its new half, splitting a shot leaves all free layers intact', () => {
  const t = draft();
  const layer = t.layers![1]!;
  const cut = parseTimeline(splitSelection(t,'webm',40,()=> 'tail').timeline);
  assert.deepEqual(cut.layers!.slice(1,3),[
    {...layer,end:40},{...layer,id:'tail',start:40,video:{...layer.video,inFrame:35}},
  ]);
  assert.deepEqual(cut.clips,t.clips);
  const shot = parseTimeline(splitSelection(t,'a',20,()=> 'part').timeline);
  assert.deepEqual(shot.layers,t.layers);
  assert.deepEqual(shot.clips[1]!.transform,t.clips[0]!.transform);
  assert.equal(projectTimelineLayers(shot).clips[1]!.overlays[0]!.video!.inFrame,15);
  const swapped = replaceShot(t,'a',{kind:'image',assetId:randomUUID(),name:'Still',sourceFrames:80,mimeType:'image/png'});
  assert.deepEqual(parseTimeline(swapped).clips[0]!.transform,t.clips[0]!.transform);
});

test('attached video spans only available source frames through shot trims and clipboard splits', () => {
  const t=draft();
  const o=t.layers![1]!;
  const local:TimelineOverlay={...o,start:0,end:40,video:{...o.video!,sourceFrames:50}};
  t.layers=[];
  t.clips[0]!.overlays=[local];
  const split = parseTimeline(splitTimeline(t,17));
  assert.equal(split.clips[1]!.overlays[0]!.video!.inFrame,22);
  const trimmed = parseTimeline(trimTimeline(t,'a','in',8));
  assert.equal(trimmed.clips[0]!.overlays[0]!.video!.inFrame,13);
  const extended = parseTimeline(trimTimeline(trimTimeline(t,'a','in',-10),'a','out',20));
  assert.deepEqual(extended.clips[0]!.overlays,[{...local,start:5,end:55,video:{...local.video,inFrame:0}}]);
  const pasted = pasteSelection(t,copySelection(t,'a')!,10).timeline;
  assert.deepEqual(pasted.clips.slice(0,3).map(c=>c.overlays[0]!.video!.inFrame),[5,5,15]);
});

test('pasting or reusing layers preserves trims, transform, stacking and independent copies', () => {
  const t=draft();
  const copied=copySelection(t,'webm')!;
  const paste=pasteSelection(t,copied,105);
  assert.equal(paste.truncated,true);
  const added=paste.timeline.layers!.at(-1)!;
  assert.deepEqual(added,{...t.layers![1],id:paste.selected,start:105,end:120});
  added.video!.opacity=0;
  assert.equal(pasteSelection(t,copied,0).timeline.layers!.at(-1)!.video!.opacity,0.8);
  const group=makePreset(t,['pip','shade','webm'],'component','Workout recap');
  const copy=applyPreset(t,group,'a',75);
  const layers=getTimelineLayers(copy.timeline).slice(-3);
  assert.deepEqual(layers.map(o=>[o.kind,o.start,o.end,o.video?.inFrame]),[
    ['video',75,120,5],['gradient',75,120,undefined],['video',95,120,0],
  ]);
  assert.deepEqual(layers[0]!.video,t.layers![1]!.video);
  assert.notEqual(layers[0]!.id,t.layers![1]!.id);
  assert.throws(()=>makePreset(t,['webm'],'style','Invalid'),/one text/);
});

test('malformed transforms, source offsets and mixed layer types are rejected', () => {
  const t=draft(), o=t.layers![1]!;
  const validate=(patch:unknown)=>parseTimeline({...t,layers:[patch]});
  for (const patch of [{x:-1},{x:1081},{y:1921},{y:0.5},{scale:3.1},{scale:0},{fit:'stretch'},{url:'x'}]) {
    const clip=t.clips[0]!;
    assert.throws(()=>parseTimeline({...t,clips:[{...clip,transform:{...clip.transform,...patch}},...t.clips.slice(1)]}));
    assert.throws(()=>validate({...o,video:{...o.video,...patch}}));
  }
  for (const patch of [{opacity:-1},{opacity:2},{volume:1.1},{inFrame:-1},{inFrame:1.5},{sourceFrames:94}]) {
    assert.throws(()=>validate({...o,video:{...o.video,...patch}}));
  }
  for (const patch of [{assetId:undefined},{video:undefined},{kind:'graphic'},{kind:'text',assetId:undefined},
    {imageBox:{x:0,y:0,width:500,opacity:1}},{gradient:DEFAULT_GRADIENT}]) {
    assert.throws(()=>validate({...o,...patch}));
  }
});

test('four simultaneous video overlays exclude base footage, stills, and adjacent cuts', () => {
  const t = draft();
  const o = t.layers![1]!;
  t.layers!.push({ ...o, id:'extra' }, { ...o, id:'left', end:60 }, { ...o, id:'right', start:60 });
  assert.deepEqual(parseTimeline(t),t);
  assert.throws(() => pasteSelection(t, copySelection(t,'webm')!, 55), /4 video layers/);
  t.clips[1]!.overlays.push({ ...o, id:'attached', start:20, end:21 });
  assert.throws(() => parseTimeline(t), /4 video layers/);
  const videos = getTimelineLayers(t).filter(o => o.kind === 'video');
  assert.throws(() => makePreset(t, videos.map(o => o.id), 'component', 'Too many'), /4 video layers/);
});
