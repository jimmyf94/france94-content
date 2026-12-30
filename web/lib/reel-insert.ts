import { clipAt, clipFrames, MAX_TIMELINE_FRAMES, parseTimeline, timelineFrames,
  type ReelTimeline, type TimelineClip, type TimelineSource } from '@fr94/reel-timeline';

export type MediaRole = 'shot' | 'graphic' | 'video' | 'audio';
export type Insertion = { source:TimelineSource; role:MediaRole };
export const centered = { x:540, y:960, scale:1 };

// Insert a batch as a single undo step. Shots stay in drop order. Timed
// overlays and audio all begin at the playhead, even in a mixed selection.
export function insertMedia(t:ReelTimeline, items:Insertion[], index:number, frame:number) {
  const clips=[...t.clips], layers=[...(t.layers??[])], audio=[...t.audio];
  let room=MAX_TIMELINE_FRAMES-timelineFrames(t);
  const added:TimelineClip[]=[];
  for(const {role,source} of items) {
    if(role!=='shot') continue;
    const {assetId,name,kind,sourceFrames}=source;
    if(kind==='audio') throw new Error('Choose a video or image for a shot.');
    const length=Math.min(sourceFrames,kind==='image'?90:150,room);
    if(length<1) throw new Error('Trim the Reel before adding more shots.');
    room-=length;
    added.push({id:crypto.randomUUID(),assetId,name,kind,sourceFrames,volume:t.audio.length?0:1,
      inFrame:0,outFrame:length,overlays:[]});
  }
  clips.splice(index+1,0,...added);
  const next={...t,clips,audio,layers};
  const n=timelineFrames(next);
  let selected=added.at(0)?.id;
  let at=clips.slice(0,index+1).reduce((s,c)=>s+clipFrames(c),0);
  for(const {role,source} of items) {
    if(role==='shot') continue;
    const {assetId,name,kind,sourceFrames}=source;
    if(kind!==(role==='graphic'?'image':role)) throw new Error('This asset cannot go on that track.');
    selected=crypto.randomUUID();
    at=frame;
    const timing={id:selected,assetId,start:frame,end:Math.min(n,frame+sourceFrames)};
    if(role==='audio') audio.push({...timing,name,volume:0.65,inFrame:0,sourceFrames});
    else {
      const common={...timing,text:name.slice(0,400),color:'#ffffff',size:80,y:960};
      if(role==='video') layers.push({...common,kind:'video',video:{...centered,opacity:1,volume:0,sourceFrames,inFrame:0}});
      else {
        const {item,start}=clipAt(next,frame);
        layers.push({...common,kind:'graphic',end:start+clipFrames(item),imageBox:{x:540,y:960,width:600,opacity:1}});
      }
    }
  }
  if(!selected) throw new Error('Choose media to add.');
  return {timeline:parseTimeline(next),selected,frame:at};
}

export function changeVideoOrder(t:ReelTimeline,id:string,direction:1|-1) {
  const layers=[...t.layers??[]];
  const pos=layers.findIndex(o=>o.id===id&&o.kind==='video');
  if(pos<0) return t;
  for(let i=pos+direction;layers[i];i+=direction){
    if(layers[i].kind!=='video')continue;
    [layers[pos],layers[i]]=[layers[i],layers[pos]];
    return {...t,layers};
  }
  return t;
}
