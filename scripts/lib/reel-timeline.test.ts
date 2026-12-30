import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { DEFAULT_GRADIENT } from './reel-gradient.js';
import { canSplitSelection, clipAt, clipFrames, editTimelineLayer, getTimelineLayers, layerDeltaLimits,
  parseTimeline, projectTimelineLayers, removeTimelineLayer, replaceShot, setClips, splitSelection,
  splitTimeline, timelineAssetIds, timelineFrames, trimTimeline, type ReelTimeline } from './reel-timeline.js';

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

test('cutting only audio at a shot boundary preserves the source clock and selects the new half', () => {
  const t = draft();
  const {timeline,selected} = splitSelection(t,'sound',90,()=> 'tail');
  const next = parseTimeline(timeline);
  assert.equal(selected,'tail');
  assert.deepEqual(next.clips,t.clips);
  assert.deepEqual(next.audio,[{...t.audio[0],end:90},{...t.audio[0],id:'tail',start:90,inFrame:140}]);
  for (const [id,f] of [['sound',10],['sound',120],['detail',4],['detail',60],['b',32],['missing',40]] as const) {
    assert.equal(canSplitSelection(t,id,f),false);
    assert.equal(splitSelection(t,id,f).timeline,t);
  }
});

test('moving an audio part keeps its source, trimming its start keeps the remaining samples in sync', () => {
  const t = draft();
  const trim = parseTimeline(editTimelineLayer(t,'sound','in',20));
  assert.deepEqual(trim.audio[0],{...t.audio[0],start:30,inFrame:80});
  const moved = parseTimeline(editTimelineLayer(trim,'sound','move',-200));
  assert.deepEqual(moved.audio[0],{...t.audio[0],start:0,end:90,inFrame:80});
  assert.deepEqual(layerDeltaLimits(moved,'sound','out'),{min:-89,max:0});
  assert.equal(editTimelineLayer(moved,'sound','out',500),moved);
  const single = parseTimeline(editTimelineLayer(moved,'sound','out',-500));
  assert.equal(single.audio[0]!.end,1);
  const end = editTimelineLayer(single,'sound','move',500);
  assert.deepEqual(layerDeltaLimits(end,'sound','in'),{min:-80,max:0});
  assert.deepEqual(parseTimeline(editTimelineLayer(end,'sound','in',-500)).audio[0],
    {...t.audio[0],start:39,end:120,inFrame:0});
});

test('splitting a graphic keeps its animation phase and leaves every other layer alone', () => {
  const t = draft();
  const {timeline,selected} = splitSelection(t,'detail',32,()=> 'second');
  assert.equal(selected,'second');
  const next = parseTimeline(timeline);
  assert.deepEqual(next.audio,t.audio);
  assert.deepEqual(next.clips[0]!.overlays[0],t.clips[0]!.overlays[0]);
  assert.deepEqual(next.clips[0]!.overlays.slice(1).map(o=>[o.id,o.start,o.end,o.enterFrames]),
    [['detail',30,32,4],['second',32,60,2]]);
  assert.deepEqual(removeTimelineLayer(next,selected).clips[0]!.overlays.map(o=>o.id),['art','detail']);
});

test('graphics dragged across cuts have one identity and project seamlessly onto both shots', () => {
  const t = draft();
  const moved = parseTimeline(editTimelineLayer(t,'detail','move',58));
  assert.deepEqual(getTimelineLayers(moved).map(o=>[o.id,o.start,o.end]),[['art',0,90],['detail',88,118]]);
  const view = projectTimelineLayers(moved);
  assert.deepEqual(view.clips.map(c=>c.overlays.filter(o=>o.id==='detail').map(o=>[o.start,o.end,o.enterFrames])),
    [[[88,90,4]],[[0,28,2]]]);
  const only = removeTimelineLayer(moved,'art');
  assert.ok(timelineAssetIds(only).includes(t.clips[0]!.overlays[0]!.assetId!));
  assert.equal(setClips(only,[only.clips[0]!]).layers![0]!.end,90);
  const split = parseTimeline(splitSelection(only,'detail',90,()=> 'tail').timeline);
  assert.deepEqual(split.layers!.map(o=>[o.start,o.end,o.enterFrames]),[[88,90,4],[90,118,2]]);
  const shifted = parseTimeline(editTimelineLayer(split,'tail','out',20));
  assert.equal(shifted.layers![1]!.end,120);
});

test('splitting footage alone leaves unselected titles editable as single blocks', () => {
  const t = draft();
  const next = parseTimeline(splitSelection(t,'a',32,()=> 'right').timeline);
  assert.deepEqual(next.clips.map(c=>[c.id,c.inFrame,c.outFrame]),[['a',10,42],['right',42,100],['b',2,32]]);
  assert.deepEqual(getTimelineLayers(next),getTimelineLayers(t));
  assert.deepEqual(next.audio,t.audio);
  assert.equal(projectTimelineLayers(next).clips[1]!.overlays[1]!.enterFrames,2);
});

test('text style survives a split, invalid paint, font and timing data are rejected', () => {
  const cue = {id:'title',kind:'text' as const,start:23,end:110,text:'Dénia',color:'#ffffff',y:980,
    size:85,font:'poppins',weight:600,italic:true,letterSpacing:1.5,lineHeight:1.2,wrap:true,boxWidth:760,
    background:'#cc0011',backgroundOpacity:0.6,outline:'#202020',outlineWidth:5};
  const t = parseTimeline({...draft(),layers:[cue]});
  const split = parseTimeline(splitSelection(t,'title',55,()=> 'tail').timeline);
  assert.deepEqual(split.layers,[{...cue,end:55},{...cue,id:'tail',start:55}]);
  for(const patch of [{id:'art'},{end:121},{font:'invalid'},{background:'url(x)'},{outline:'#fff'},
    {wrap:'true'},{boxWidth:199},{boxWidth:1001},{boxWidth:450.5},
    {outlineWidth:17},{backgroundOpacity:1.2},{weight:550},{italic:'true'},{lineHeight:0.3},{letterSpacing:34},
    {font:'custom-../invalid'},{font:'https://example.invalid/font.woff'}]) {
    assert.throws(()=>parseTimeline({...t,layers:[{...cue,...patch}]}));
  }
});

test('only gradients have colour stops and only image graphics can have an image box', () => {
  const t = draft();
  const shade = {id:'shade',kind:'gradient',start:0,end:90,text:'',color:'#ffffff',y:0,size:70};
  const imageBox = {width:380,x:540,y:1620,opacity:0.72};
  const logo = {...t.clips[0]!.overlays[0]!,id:'logo',imageBox};
  const withLayer = (layer:unknown) => parseTimeline({...t,layers:[layer]});
  assert.deepEqual(withLayer(logo).layers,[logo]);
  assert.throws(()=>withLayer(shade),/gradient/);
  assert.throws(()=>withLayer({...shade,gradient:DEFAULT_GRADIENT,assetId:logo.assetId}),/graphic source/);
  assert.throws(()=>withLayer({...shade,gradient:DEFAULT_GRADIENT,imageBox}),/image box/);
  assert.throws(()=>withLayer({...logo,gradient:DEFAULT_GRADIENT}),/gradient/);
  for (const patch of [{direction:'diagonal'},{extent:0},{extent:101},{extent:30.5},{from:'#fff'},
    {to:'url(x)'},{fromOpacity:1.1},{toOpacity:-0.1},{unknown:true}]) {
    assert.throws(()=>withLayer({...shade,gradient:{...DEFAULT_GRADIENT,...patch}}),/gradient/);
  }
  for (const patch of [{width:49},{width:1081},{x:-1},{x:1081},{y:1921},{y:0.1},{opacity:2},{url:'x'}]) {
    assert.throws(()=>withLayer({...logo,imageBox:{...imageBox,...patch}}),/imageBox/);
  }
});

test('projection shades footage behind captions and logos across cuts without reordering the draft', () => {
  const t = draft();
  const sources = timelineAssetIds(t);
  const shade = {id:'local',kind:'gradient' as const,gradient:DEFAULT_GRADIENT,
    start:0,end:90,text:'',color:'#ffffff',y:0,size:70};
  t.clips[0]!.overlays.push(shade);
  const attached = projectTimelineLayers(parseTimeline(t));
  assert.deepEqual(attached.clips[0]!.overlays.map(o=>o.id),['local','art','detail']);
  t.layers = [
    {id:'title',kind:'text',text:'Dénia',start:65,end:105,color:'#ffffff',y:400,size:60,wrap:true,boxWidth:810},
    {...shade,id:'fade',start:76,end:110},
    {...t.clips[0]!.overlays[0]!,id:'logo',start:70,end:115,imageBox:{width:275,x:210,y:130,opacity:0.65}},
    {...shade,id:'tint',start:70,end:90,gradient:{...DEFAULT_GRADIENT,direction:'left'}},
  ];
  const draftBefore = structuredClone(t);
  const view = projectTimelineLayers(t);
  assert.deepEqual(view.clips.map(c=>c.overlays.map(o=>o.id)),[
    ['local','fade','tint','art','detail','title','logo'], ['fade','title','logo'],
  ]);
  assert.deepEqual(view.clips[1]!.overlays,[
    {...t.layers[1],start:0,end:20},{...t.layers[0],start:0,end:15},{...t.layers[2],start:0,end:25},
  ]);
  assert.deepEqual(timelineAssetIds(view),sources);
  assert.deepEqual(t,draftBefore);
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
