import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { applyPreset, makePreset, parsePresetDraft, type ReelPreset } from './reel-presets.js';
import { getTimelineLayers, parseTimeline } from './reel-timeline.js';

function draft() {
  const clip = { kind:'video', name:'Run', inFrame:5, outFrame:65, sourceFrames:90, volume:0.6 };
  const cue = { color:'#ffffff', y:900, size:80, start:10, end:45 };
  return parseTimeline({
    version:1,
    clips:[
      { ...clip, id:'a', assetId:randomUUID(), overlays:[
        { ...cue, id:'logo', kind:'graphic', text:'Logo', assetId:randomUUID(),
          imageBox:{ x:140, y:190, width:200, opacity:0.85 }, enterFrames:3 },
      ] },
      { ...clip, id:'b', assetId:randomUUID(), overlays:[
        { ...cue, id:'target', kind:'text', text:'Ça coûte combien ?',
          background:'#ffffff', backgroundOpacity:0.8, weight:800, italic:true },
      ] },
    ],
    layers:[
      { ...cue, id:'fade', kind:'gradient', text:'Gradient', start:0, end:100,
        gradient:{from:'#123456',to:'#FFFFFF',fromOpacity:0.75,toOpacity:0,direction:'up',extent:65} },
      { ...cue, id:'private-source-id', kind:'text', text:'Départ de Dénia', start:10, end:60, y:1450,
        size:70, font:'custom-'+randomUUID(), letterSpacing:1.5, lineHeight:1.28, wrap:true,
        boxWidth:750, outline:'#110044', outlineWidth:3, enterFrames:2 },
    ],
    audio:[{ id:'sound', name:'Mix', assetId:randomUUID(), start:20, end:80,
      inFrame:25, sourceFrames:100, volume:0.3 }],
  });
}

test('style normalization always removes words, source identity and timing, including raw API input', () => {
  const t = draft();
  const source = t.layers![1]!;
  const style = makePreset(t,[source.id],'style','  Mon titre  ');
  assert.deepEqual(style,{ name:'Mon titre',kind:'style',
    layers:[{ ...source,id:'layer-1',start:0,end:90,text:'New title' }] });
  assert.deepEqual(parsePresetDraft({...style,layers:[source]}),style);
  assert.deepEqual(parsePresetDraft(JSON.parse(JSON.stringify(style))),style);
  assert.equal(source.id,'private-source-id');
  assert.equal(source.text,'Départ de Dénia');
});

test('styles replace the full style of an attached or independent title without changing its text or timing', () => {
  const t = draft();
  const before = structuredClone(t);
  const style = makePreset(t,['private-source-id'],'style','Brand');
  const target = t.clips[1]!.overlays[0]!;
  const edit = applyPreset(t,style,target.id,80);
  assert.equal(edit.selected,target.id);
  assert.equal(edit.frame,80);
  assert.deepEqual(edit.timeline.clips[1]!.overlays,[{
    ...style.layers[0],id:target.id,text:target.text,start:target.start,end:target.end,
  }]);
  assert.deepEqual(edit.timeline.layers,t.layers);
  const reverse = makePreset(t,[target.id],'style','Simple');
  const cue = t.layers![1]!;
  const next = applyPreset(t,reverse,cue.id,110);
  assert.equal(next.frame,cue.end-1);
  assert.deepEqual(next.timeline.layers![1],{...target,id:cue.id,text:cue.text,start:cue.start,end:cue.end});
  assert.deepEqual(t,before);
});

test('applying a saved style without a selected title creates a new title up to the current cut', () => {
  const t = draft();
  const saved: ReelPreset = { ...makePreset(t,['private-source-id'],'style','Caption'),
    id:randomUUID(),createdAt:'2026-12-30T00:00:00Z' };
  for (const [selected,frame,end] of [['',18,60],['logo',59,60],['sound',60,120],['fade',77,120],['b',119,120]] as const) {
    const edit = applyPreset(t,saved,selected,frame,()=> 'new');
    assert.equal(edit.selected,'new');
    assert.equal(edit.frame,frame);
    assert.deepEqual(edit.timeline.layers,[...t.layers!,{ ...saved.layers[0],id:'new',start:frame,end }]);
    assert.deepEqual(edit.timeline.clips,t.clips);
    assert.deepEqual(edit.timeline.audio,t.audio);
  }
  assert.throws(()=>applyPreset(t,saved,'missing',10),/selected item/);
});

test('components preserve stacking order and relative times across cuts, and insert independent editable copies', () => {
  const t = draft();
  const layers = getTimelineLayers(t).filter(o=>o.id!=='fade');
  const component = makePreset(t,['private-source-id','target','logo'],'component','Intro');
  assert.deepEqual(component.layers,layers.map((o,i)=>({
    ...o,id:'layer-'+(i+1),start:o.start-10,end:o.end-10,
  })));
  const edit = applyPreset(t,component,'target',20);
  const added = edit.timeline.layers!.slice(t.layers!.length);
  assert.equal(edit.selected,added[2]!.id);
  assert.equal(edit.frame,20);
  assert.deepEqual(added,layers.map((o,i)=>({
    ...o,id:added[i]!.id,start:o.start+10,end:o.end+10,
  })));
  assert.deepEqual(edit.timeline.clips,t.clips);
  assert.deepEqual(edit.timeline.audio,t.audio);
  added[0]!.imageBox!.opacity = 0;
  assert.equal(component.layers[0]!.imageBox!.opacity,0.85);
  component.layers[0]!.imageBox!.x = 0;
  assert.equal(t.clips[0]!.overlays[0]!.imageBox!.x,140);
});

test('a short destination scales the group together and even one frame preserves every layer', () => {
  const t = draft();
  const component = makePreset(t,['fade','target','logo'],'component','End');
  const half = applyPreset(t,component,'a',70);
  const added = half.timeline.layers!.slice(2);
  assert.deepEqual(added.map(o=>[o.kind,o.start,o.end]),[
    ['graphic',75,91],['text',103,120],['gradient',70,118],
  ]);
  assert.equal(half.selected,added[2]!.id);
  const last = applyPreset(t,component,'b',119);
  assert.deepEqual(last.timeline.layers!.slice(2).map(o=>[o.start,o.end]),[[119,120],[119,120],[119,120]]);
  const fade = makePreset(t,['fade'],'component','Shade');
  const single = applyPreset(t,fade,'a',20);
  assert.deepEqual(single.timeline.layers!.at(-1),{...t.layers![0],id:single.selected,start:20,end:120});
});

test('bad selections, malformed presets, duplicate IDs and invalid playhead positions fail safely', () => {
  const t = draft();
  const before = structuredClone(t);
  for (const ids of [[],['a'],['sound'],['target','missing'],['target','target']]) {
    assert.throws(()=>makePreset(t,ids,'component','Group'));
  }
  for (const ids of [['fade'],['logo'],['private-source-id','target']]) {
    assert.throws(()=>makePreset(t,ids,'style','Title'),/one text/);
  }
  const preset = makePreset(t,['private-source-id'],'component','Title');
  const o = preset.layers[0]!;
  for (const name of ['', '  ', 'a'.repeat(81),'two\nlines','a\0b']) {
    assert.throws(()=>parsePresetDraft({...preset,name}),/name/);
  }
  for (const patch of [{ kind:'video' },{ kind:'audio' },{ kind:'gradient' },{ kind:'graphic' },
    { start:50 },{ end:3601 },{ boxWidth:1001 },{ font:'invalid' },{ text:'  ' },{ unknown:1 }]) {
    assert.throws(()=>parsePresetDraft({...preset,layers:[{...o,...patch}]}));
  }
  assert.throws(()=>parsePresetDraft({...preset,extra:1}));
  assert.throws(()=>parsePresetDraft({...preset,layers:[o,o]}),/once/);
  for (const frame of [-1,0.5,120,NaN]) assert.throws(()=>applyPreset(t,preset,'a',frame),/playhead/);
  assert.throws(()=>applyPreset(t,preset,'a',0,()=> 'sound'),/Duplicate/);
  assert.throws(()=>applyPreset(t,{...preset,layers:[]},'a',0));
  assert.deepEqual(t,before);
});

test('a component cannot exceed 48 layers or force the destination over its limits', () => {
  const t = draft();
  const preset = makePreset(t,['fade'],'component','Group');
  const layers = Array.from({length:48},(_,i)=>({...preset.layers[0]!,id:'layer-'+i,end:3600}));
  const full = parsePresetDraft({...preset,layers});
  assert.equal(full.layers.length,48);
  assert.throws(()=>parsePresetDraft({...preset,layers:[...layers,{...layers[0],id:'extra'}]}),/48/);
  assert.throws(()=>applyPreset(t,full,'b',100),/48/);
});
