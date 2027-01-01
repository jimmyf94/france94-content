'use client';

import { useState, useCallback, useEffect, useMemo, useRef } from 'react';
import Link from 'next/link';
import { useTimelinePosters } from './useTimelinePosters';
import { baseSequenceKey, clipAt, clipFrames, MAX_TIMELINE_FRAMES, parseTimeline, replaceShot, setClips,
  canSplitSelection, editTimelineLayer, getTimelineLayers, projectTimelineLayers,
  removeTimelineLayer, splitSelection, timelineFrames, trimTimeline, updateTimelineLayer, type LayerAction,
  type ReelTimeline, type TimelineAudio, type TimelineClip, type TimelineOverlay, type TimelineSource,
} from '@fr94/reel-timeline';
import { copySelection, pasteSelection, type TimelineCopy } from '@fr94/reel-clipboard';
import { applyPreset, type PresetDraft } from '@fr94/reel-presets';
import { TimelinePresets, type PresetView } from './TimelinePresets';
import { DEFAULT_GRADIENT } from '@fr94/reel-gradient';
import { GradientInspector } from './TimelineGradient';
import { TimelineTracks } from './TimelineTracks';
import { TimelineLibrary } from './TimelineLibrary';
import { TimelineImport } from './TimelineImport';
import { getImportPreviews } from './uploadReelAsset';
import { mergePreviews, unsavedPreviewKey } from './unsavedPreviews';
import { centered, changeVideoOrder, insertMedia, type Insertion } from '@/lib/reel-insert';
import type { TransformChange } from './TimelineTransform';
import { TimelinePreview } from './TimelinePreview';
import { readRecovery, recoveryData } from './timelineRecovery';
import { parseRenderProgressLog } from '@fr94/reel-render-progress';
import type { PlaybackAssets } from '@/lib/timeline-playback';
import { TextStyleFields } from './TimelineText';
import css from './TimelineEditor.module.css';

type Snapshot = {
  title?:string|null; viewer?:string; job?:RenderJob|null; assets?:PlaybackAssets;
  timeline: ReelTimeline; timelineOriginal: ReelTimeline; timelineRevision: string | null;
  locked: boolean; lockReason: string | null; timelineEdited: boolean;
};
type RenderJob = {
  updated_at?:string; render_log?:unknown;
  status:string; error_message?:string; output_video_url?:string;
  reel_specification?: {timelineRevision?:string};
};
type Reel = {id:string; title:string|null};
type Props = {candidateId:string; offline?:boolean; reels?:Reel[]; onExit?:()=>void};
type Picker = 'replace'|'insert'|'audio'|'graphic'|'video';
type Edit = {timeline: ReelTimeline; selected: string; frame: number};
const uid = () => crypto.randomUUID();
const seconds = (f:number) => (f/30).toFixed(2);
const tc = (f:number) => [Math.floor(f/1800),Math.floor(f/30)%60,f%30].map(v=>String(v).padStart(2,'0')).join(':');
const describe = (e:unknown) => e instanceof Error ? e.message : 'Something went wrong.';
const api = (id:string) => '/api/content-review/candidates/'+encodeURIComponent(id);
const jobs = (id:string) => '/api/content-review/production-jobs/by-candidate/'+encodeURIComponent(id);
const bound = (x:number,max:number) => Math.min(Math.max(0,x),max);
const startOf = (t: ReelTimeline,i:number) => t.clips.slice(0,i).reduce((n,c)=>n+clipFrames(c),0);

async function request<T>(path:string,method='GET',body?:unknown,signal?:AbortSignal):Promise<T> {
  const res = await fetch(path,{method,signal,cache:'no-store',credentials:'same-origin',
    ...(body ? {headers:{'Content-Type':'application/json'},body:JSON.stringify(body)} : {})});
  const data = await res.json().catch(()=>null);
  if (!res.ok || !data) throw new Error(data?.error || 'Request failed ('+res.status+').');
  return data as T;
}

export function TimelineEditor(props:Props) {
  const {candidateId:id,offline,reels}=props;
  const [loaded,setLoaded]=useState<{id:string;snapshot: Snapshot;title:string}|null>(null);
  const [error,setError]=useState('');
  useEffect(()=>{
    const abort=new AbortController();
    request<Snapshot>(api(id)+'/timeline','GET',undefined,abort.signal).then(snapshot=>{
      const name=offline?reels?.find(r=>r.id===id)?.title:snapshot.title;
      if(!abort.signal.aborted)setLoaded({id,snapshot,title:name||'Untitled Reel'});
    }).catch(e=>{if(!abort.signal.aborted)setError(describe(e));});
    return ()=>abort.abort();
  },[id,offline,reels]);
  if(loaded?.id!==id||loaded.snapshot.locked) return <div className={css.empty}>
    <p>{error||loaded?.snapshot.lockReason||'Opening timeline…'}</p>
    <a href={offline?'/':'/content/review'}>Back to Reels</a></div>;
  return <Editor key={id} {...props} snapshot={loaded.snapshot} title={loaded.title}/>;
}

function TimeField({name,value,min,max,onSet}:{name:string;value:number;min:number;max:number;onSet:(n:number)=>void}) {
  const [text,setText]=useState(seconds(value));
  useEffect(()=>setText(seconds(value)),[value]);
  return <label className={css.timeField}>{name}
    <input type="number" step="0.01" min={seconds(min)} max={seconds(max)} value={text}
      onFocus={e=>e.target.select()} onChange={e=>setText(e.target.value)}
      onKeyDown={e=>{ if(e.key==='Enter') e.currentTarget.blur(); }}
      onBlur={()=>{
        const next = text && Number.isFinite(Number(text)) ? Math.max(min, Math.min(max,Math.round(Number(text)*30))) : value;
        setText(seconds(next));
        if(next!==value) onSet(next);
      }}/>
  </label>;
}

function Range({name,value,min,max,onSet,unit=''}:{name:string;value:number;min:number;max:number;onSet:(v:number)=>void;unit?:string}) {
  return <label className={css.range}><span>{name}<output>{value}{unit}</output></span>
    <input type="range" aria-label={name} min={min} max={max} value={value} onChange={e=>onSet(Number(e.target.value))}/></label>;
}

function Editor({candidateId:id,snapshot,title,offline,onExit,reels}:Props & {snapshot:Snapshot;title:string}) {
  const [t,setT]=useState(snapshot.timeline);
  const [saved,setSaved]=useState(snapshot);
  const [selected,setSelected]=useState(t.clips[0].id);
  const [frame,setFrame]=useState(0);
  const recoveryKey=!offline&&snapshot.viewer?'studio-cut:'+snapshot.viewer+':'+id:'';
  const [recovery,setRecovery]=useState(()=>{
    if(!recoveryKey)return null;
    try {return readRecovery(sessionStorage.getItem(recoveryKey),{revision:snapshot.timelineRevision,timeline:snapshot.timeline});}
    catch{return null;}
  });
  const latestFrame=useRef(frame);
  latestFrame.current=frame;
  const [playing,setPlaying]=useState(false);
  const [muted,setMuted]=useState(false);
  const [picker,setPicker]=useState<Picker|PresetView|null>(null);
  const [chosen,setChosen]=useState<string[]>([]);
  const inPresets=picker==='presets'||picker==='style'||picker==='component';
  const [clipboard,setClipboard]=useState<TimelineCopy|null>(null);
  const [feedback,setFeedback]=useState<{message:string}|null>(null);
  useEffect(()=>{
    if(!feedback)return;
    const timer=window.setTimeout(()=>setFeedback(null),2200);
    return ()=>window.clearTimeout(timer);
  },[feedback]);
  const [busy,setBusy]=useState('');
  const [error,setError]=useState('');
  const [notice,setNotice]=useState('');
  const [job,setJob]=useState<RenderJob|null>(snapshot.job??null);
  const [mobilePanel,setMobilePanel]=useState(false);
  const [history,setHistory]=useState<{past:Edit[];future:Edit[]}>({past:[],future:[]});
  const [drag,setDrag]=useState<{timeline:ReelTimeline;frame:number}|null>(null);
  const group=useRef({key:'',at:0});
  const n=timelineFrames(t);
  const cursor=clipAt(t,frame);
  const current=drag?.timeline??t;
  const projected=useMemo(()=>projectTimelineLayers(current),[current]);
  const layers=useMemo(()=>getTimelineLayers(current),[current]);
  const found=t.clips.findIndex(c=>c.id===selected);
  const index=found<0?cursor.index:found;
  const clip=t.clips[index];
  const start=startOf(t,index);
  const cue=layers.find(o=>o.id===selected);
  const videos=t.layers?.filter(o=>o.kind==='video')??[];
  const videoIndex=videos.findIndex(o=>o.id===selected);
  const track=current.audio.find(a=>a.id===selected);
  const dirty=useMemo(()=>t!==saved.timeline&&JSON.stringify(t)!==JSON.stringify(saved.timeline),[t,saved.timeline]);
  const original=useMemo(()=>JSON.stringify(t)===JSON.stringify(saved.timelineOriginal),[t,saved.timelineOriginal]);
  const [assets,setAssets]=useState(snapshot.assets);
  const posters=useTimelinePosters(t.clips,assets?.posters);
  const sequenceKey=useMemo(()=>baseSequenceKey(current),[current]);
  // The saved snapshot doesn't yet include dropped media or newly selected
  // library footage. Ask only for missing sources until ingest catches up.
  const pending=useMemo(()=>unsavedPreviewKey(t,saved.timeline,assets),[t,saved.timeline,assets]);
  useEffect(()=>{
    if(offline||!pending)return;
    const abort=new AbortController();
    const delays=[10_000,20_000,30_000,60_000];
    let timer:number,attempt=0;
    const refresh=async()=>{
      if(!document.hidden){
        try {
          const next=await getImportPreviews(pending.split(','),abort.signal);
          if(!abort.signal.aborted && (Object.keys(next.media).length||Object.keys(next.posters).length)){
            setAssets(old=>mergePreviews(old,next));
          }
        }catch{/* Leave the original available until a preview exists. */}
      }
      if(!abort.signal.aborted&&++attempt<delays.length)timer=window.setTimeout(refresh,delays[attempt]);
    };
    timer=window.setTimeout(refresh,delays[0]);
    return ()=>{window.clearTimeout(timer);abort.abort();};
  },[pending,offline]);
  // A new import can open before its private proxy exists. Pick up completed
  // files without reloading the document or overwriting local edits.
  useEffect(()=>{
    if(offline||!saved.timelineRevision)return;
    const ids=new Set(saved.timeline.clips.filter(c=>c.kind==='video').map(c=>c.assetId));
    for(const o of getTimelineLayers(saved.timeline))if(o.video&&o.assetId)ids.add(o.assetId);
    const base=baseSequenceKey(saved.timeline);
    const needsBase=base && assets?.base?.key!==base;
    if(!needsBase && [...ids].every(key=>assets?.media[key]))return;
    const abort=new AbortController();
    let timer:number, attempts=0;
    const refresh=async()=>{
      if(!document.hidden){
        try {
          const next=await request<PlaybackAssets>(api(id)+'/timeline?previews=1','GET',undefined,abort.signal);
          if(abort.signal.aborted)return;
          if((needsBase && next.base?.key===base)||[...ids].some(key=>next.media[key]&&!assets?.media[key])){
            setAssets(old=>({media:{...next.media,...old?.media},posters:{...next.posters,...old?.posters},
              base:next.base??old?.base}));
            return;
          }
        }catch{/* Original sources are still available. */}
      }
      if(!abort.signal.aborted&&++attempts<3)timer=window.setTimeout(refresh,attempts*75000);
    };
    timer=window.setTimeout(refresh,45000);
    return ()=>{window.clearTimeout(timer);abort.abort();};
  },[id,saved,offline,assets]);
  const canSplit=!drag&&!busy&&canSplitSelection(t,selected,frame);
  const splitTarget=track?'audio':cue?.kind??'shot';
  const copiedKind=clipboard?.kind==='layer'?clipboard.item.kind:clipboard?.kind;
  const playhead=drag?.frame??frame;
  const playable=job?.status==='produced' && !dirty && !!saved.timelineRevision
    && job.reel_specification?.timelineRevision===saved.timelineRevision;
  const rendering=job?.status==='rendering'||job?.status==='queued';
  const renderedUrl=useMemo(()=>{
    if(!playable||!job?.output_video_url||offline)return;
    const progress=parseRenderProgressLog(job.render_log);
    const version=progress?.stage==='done'?progress.updated_at:job.updated_at;
    try {
      const url=new URL(job.output_video_url,window.location.origin);
      if(version)url.searchParams.set('v',version);
      if(url.protocol==='https:'||url.origin===window.location.origin)return url.href;
    }catch{ /* fall back to the timeline */ }
  },[playable,job,offline]);
  const pause=useCallback(()=>setPlaying(false),[]);
  useEffect(()=>{
    const hide=()=>{if(document.hidden)pause();};
    document.addEventListener('visibilitychange',hide);
    return ()=>document.removeEventListener('visibilitychange',hide);
  },[pause]);
  const failed=useCallback((msg:string)=>{setPlaying(false);setError(msg);},[]);
  const seek=(at:number)=>{
    pause();
    const next=bound(at,n-1);
    setFrame(next);
    const target=clipAt(t,next);
    if(target.index!==index && !track && !cue) setSelected(target.item.id);
  };
  useEffect(()=>{
    if(playing && !track && !cue && index!==cursor.index)setSelected(cursor.item.id);
  },[playing,track,cue,index,cursor.index,cursor.item.id]);
  const select=(key:string)=>{setSelected(key);setPicker(null);};
  const jump=(i:number)=>{seek(startOf(t,i));select(t.clips[i].id);};
  const browse=(mode:Picker)=>{pause();setPicker(mode);setMobilePanel(true);};
  function presets(mode:PresetView){
    if(busy||drag)return;
    pause();setPicker(mode);setMobilePanel(true);
    setChosen(cue?[cue.id]:layers.filter(o=>o.start<=frame&&o.end>frame).map(o=>o.id));
  }
  function toggleLayer(key:string){
    setChosen(ids=>ids.includes(key)?ids.filter(id=>id!==key):[...ids,key]);
  }
  function insertPreset(preset:PresetDraft){
    if(busy||drag)return;
    const edit=applyPreset(t,preset,selected,frame);
    apply(edit.timeline,edit.selected,edit.frame);
    setPicker(null);
    setFeedback({message:preset.kind==='style'?'Text style applied':'Component inserted'});
  }
  const toggle=()=>{if(frame===n-1)setFrame(0);setPlaying(!playing);};
  const currentJob=useCallback(async()=>{
    const r=await fetch(jobs(id),{cache:'no-store'});
    if (r.status===404) return null;
    if(!r.ok) throw new Error('Could not read render progress.');
    return (await r.json()).job as RenderJob;
  },[id]);
  useEffect(()=>{
    let live=true;
    const read=()=>void currentJob().then(j=>{
      if(!live) return;
      if(j?.reel_specification?.timelineRevision===saved.timelineRevision) {
        setJob(j);
        if(j?.status==='produced') setNotice('Export ready');
        if(j?.status==='failed') setError(j.error_message||'Render failed. Try again.');
      }
    }).catch(e=>{if(live&&rendering)setError(describe(e));});
    if(!rendering && snapshot.job===undefined && saved.timelineRevision===snapshot.timelineRevision)read();
    const timer=rendering?window.setInterval(read,3000):null;
    return ()=>{live=false;if(timer)window.clearInterval(timer);};
  },[currentJob,rendering,saved.timelineRevision,snapshot]);
  useEffect(()=>{
    if(!dirty) return;
    const protect=(e:BeforeUnloadEvent)=>{e.preventDefault();e.returnValue='';};
    window.addEventListener('beforeunload',protect);
    return ()=>window.removeEventListener('beforeunload',protect);
  },[dirty]);

  useEffect(()=>{
    if(!recoveryKey||recovery)return;
    if(!dirty){
      try{sessionStorage.removeItem(recoveryKey);}catch{/* storage unavailable */}
      return;
    }
    // Debounce gestures, flush immediately if the OS backgrounds this tab.
    const backup=()=>{
      try{
        sessionStorage.setItem(recoveryKey,recoveryData({revision:saved.timelineRevision,timeline:saved.timeline},
          {timeline:t,frame:latestFrame.current}));
      }catch{/* Storage may be disabled or full. Never block normal saving. */}
    };
    const hide=()=>{if(document.hidden)backup();};
    const timer=window.setTimeout(backup,200);
    window.addEventListener('pagehide',backup);
    document.addEventListener('visibilitychange',hide);
    return ()=>{
      window.clearTimeout(timer);
      window.removeEventListener('pagehide',backup);
      document.removeEventListener('visibilitychange',hide);
    };
  },[recoveryKey,recovery,dirty,saved,t]);

  function apply(next:ReelTimeline,key=selected,at=frame,batch='') {
    if(busy||next===t)return;
    try{parseTimeline(next);}catch(e){setError(describe(e));return;}
    if(JSON.stringify(next)===JSON.stringify(t)) return;
    const same=batch && group.current.key===batch && Date.now()-group.current.at<600;
    group.current={key:batch,at:Date.now()};
    setHistory(h=>({past:same?h.past:[...h.past.slice(-59),{timeline:t,selected,frame}],future:[]}));
    pause();setError('');setNotice('');setT(next);setSelected(key);setFrame(bound(at,timelineFrames(next)-1));
  }
  function undo(redo=false) {
    const next=(redo?history.future:history.past).at(-1);
    if(!next||busy||drag)return;
    const here={timeline:t,selected,frame};
    setHistory(redo?{past:[...history.past,here],future:history.future.slice(0,-1)}
      :{past:history.past.slice(0,-1),future:[...history.future,here]});
    group.current.key='';pause();setT(next.timeline);setError('');setNotice('');setPicker(null);setFeedback(null);
    setFrame(next.frame);setSelected(next.selected);
  }
  function move(key:string,to:number) {
    const list=[...t.clips],from=list.findIndex(v=>v.id===key);
    if(from<0||to<0||to>=list.length||from===to)return;
    list.splice(to,0,...list.splice(from,1));
    const next=setClips(t,list);apply(next,key,startOf(next,to));
  }
  function trim(key:string,edge:'in'|'out',delta:number) {
    const next=trimTimeline(t,key,edge,delta),i=next.clips.findIndex(c=>c.id===key);
    apply(next,key,startOf(next,i)+(edge==='out'?clipFrames(next.clips[i])-1:0));
  }
  function patchClip(patch:Partial<TimelineClip>,key=selected,batch=''){
    apply({...t,clips:t.clips.map(c=>c.id===clip.id?{...c,...patch}:c)},key,frame,batch);
  }
  function patchCue(patch:Partial<TimelineOverlay>,batch=''){
    if (!cue) return;
    const updated={...cue,...patch};
    const at=patch.start??(patch.end!=null?patch.end-1:Math.max(cue.start,Math.min(frame,cue.end-1)));
    apply(updateTimelineLayer(t,updated),selected,at,batch);
  }
  function resizeBox(boxWidth:number,phase:'preview'|'commit'|'cancel'){
    if(phase!=='preview')setDrag(null);
    if(phase==='cancel'||busy||cue?.kind!=='text')return;
    const next=updateTimelineLayer(t,{...cue,boxWidth});
    if(phase==='preview')setDrag({timeline:next,frame});
    else apply(next);
  }
  const transform:TransformChange=(value,phase)=>{
    if(phase!=='preview')setDrag(null);
    if(phase==='cancel'||busy)return;
    const next=cue?.video?updateTimelineLayer(t,{...cue,video:{...cue.video,...value}}):
      {...t,clips:t.clips.map(c=>c.id===selected?{...c,transform:{...c.transform,...value}}:c)};
    if(phase==='preview')setDrag({timeline:next,frame});
    else apply(next);
  };
  function editLayer(key:string,action:LayerAction,delta:number,preview=false){
    if(!preview)setDrag(null);
    if(busy)return;
    const next=editTimelineLayer(t,key,action,delta);
    const item=next.audio.find(a=>a.id===key)??getTimelineLayers(next).find(o=>o.id===key);
    if(!item||next===t){setDrag(null);return;}
    const at=action==='out'?item.end-1:action==='in'?item.start:
      Math.max(item.start,Math.min(item.end-1,frame+delta));
    pause();
    if(preview)setDrag({timeline:next,frame:at});
    else apply(next,key,at);
  }
  function patchSound(patch:Partial<TimelineAudio>,batch=''){
    apply({...t,audio:t.audio.map(a=>a.id===selected?{...a,...patch}:a)},selected,frame,batch);
  }
  function remove(){
    if(cue||track) apply(removeTimelineLayer(t,selected),cursor.item.id);
    else if(t.clips.length>1){
      const next=setClips(t,t.clips.filter(c=>c.id!==clip.id)),i=Math.min(index,next.clips.length-1);
      apply(next,next.clips[i].id,startOf(next,i));
    }
  }
  function split(){
    if(!canSplit)return;
    const cut=splitSelection(t,selected,frame);
    apply(cut.timeline,cut.selected);
  }
  function copy(){
    const item=copySelection(t,selected);
    if(!item)return;
    setClipboard(item);
    setFeedback({message:'Copied '+splitTarget});
  }
  function paste(){
    if(!clipboard||drag||busy)return;
    try{
      const edit=pasteSelection(t,clipboard,frame);
      apply(edit.timeline,edit.selected,edit.frame);
      setPicker(null);
      setFeedback({message:'Pasted '+copiedKind+(edit.truncated?' · trimmed to end of Reel':'')});
    }catch(e){setFeedback(null);setError(describe(e));}
  }
  function addLayer(values:Pick<TimelineOverlay,'kind'|'text'> & Partial<TimelineOverlay>){
    const layer:TimelineOverlay={id:uid(),start:frame,end:cursor.start+clipFrames(cursor.item),
      color:'#ffffff',size:80,y:960,...values};
    apply({...t,layers:[...(t.layers??[]),layer]},layer.id);
    setPicker(null);setMobilePanel(true);
  }
  function addText(){addLayer({kind:'text',text:'New title',y:1120,font:'poppins',weight:700});}
  function addGradient(){addLayer({kind:'gradient',text:'Gradient',gradient:{...DEFAULT_GRADIENT}});}
  function insert(items:Insertion[],previews?:PlaybackAssets){
    const edit=insertMedia(t,items,index,frame);
    if(previews)setAssets(old=>mergePreviews(old,previews));
    apply(edit.timeline,edit.selected,edit.frame);
    setPicker(null);setMobilePanel(false);
  }
  function pick(source:TimelineSource,previews?:PlaybackAssets) {
    if(picker==='replace'){
      const shorter=source.sourceFrames<clipFrames(clip);
      if(shorter&&!confirm('This clip is shorter. Shorten this shot to '+seconds(source.sourceFrames)+'s?'))return;
      if(previews)setAssets(old=>mergePreviews(old,previews));
      apply(replaceShot(t,clip.id,source),clip.id,start);
    }else{
      try{insert([{source,role:picker==='graphic'||picker==='audio'||picker==='video'?picker:'shot'}],previews);}
      catch(e){setError(describe(e));return;}
    }
    setPicker(null);setMobilePanel(false);
  }
  async function save(render=false) {
    pause();setBusy(render?'Rendering':'Saving');setError('');setNotice('');
    try {
      let state=saved;
      if(dirty||!saved.timelineRevision){
        state=await request<Snapshot>(api(id)+'/timeline','PATCH',{timeline:t,timelineRevision:saved.timelineRevision});
        setSaved(state);setT(state.timeline);setJob(null);setNotice('Changes saved');
      }
      if(render){
        const result=await request<{message?:string;job?:RenderJob;dispatched?:boolean}>(api(id)+'/render-reel','POST',
          {timelineRevision:state.timelineRevision});
        setJob(result.job||{status:'queued'});
        if(result.dispatched===false) setError(result.message||'Could not start worker. Retry render.');
        else setNotice(result.message||'Render queued');
      }
    }catch(e){setError(describe(e));}finally{setBusy('');}
  }

  useEffect(()=>{
    function key(e:KeyboardEvent) {
      if(recovery||e.defaultPrevented||busy||e.isComposing||document.querySelector('dialog[open]')||e.target instanceof HTMLInputElement&&e.target.type!=='range'||e.target instanceof HTMLTextAreaElement||
        e.target instanceof HTMLSelectElement||e.target instanceof HTMLElement&&e.target.isContentEditable)return;
      if(e.key==='Escape'){setPicker(null);setMobilePanel(false);return;}
      if(picker||drag)return;
      const k=e.key.toLowerCase(), mod=e.ctrlKey||e.metaKey;
      if(mod&&!e.altKey&&!e.shiftKey&&(k==='c'||k==='v')){
        if(k==='c'&&window.getSelection()?.toString()||k==='v'&&!clipboard)return;
        e.preventDefault();
        if(!e.repeat){if(k==='c')copy();else paste();}
        return;
      }
      if(e.target instanceof HTMLInputElement)return;
      if(mod&&k==='s')void save();
      else if(mod&&k==='z') undo(e.shiftKey);
      else if((mod&&k==='k')||(!mod&&k==='s'))split();
      else if(!mod&&k===' '&&!(e.target instanceof HTMLButtonElement)) toggle();
      else if(!mod&&(k==='backspace'||k==='delete'))remove();
      else if(!mod&&(k==='arrowright'||k==='arrowleft'))seek(frame+(k==='arrowright'?1:-1)*(e.shiftKey?30:1));
      else return;
      e.preventDefault();
    }
    document.addEventListener('keydown',key);return ()=>document.removeEventListener('keydown',key);
  });
  const volume=track?.volume??clip.volume;
  const back=offline?'/':'/content/review?post_type=reel&q='+encodeURIComponent(title.split(',')[0]);
  if(recovery)return <div className={css.empty}>
    <strong>{title}</strong>
    <p>Restore unsaved edits from this tab?</p>
    <div className={css.header}>
      <button onClick={()=>setRecovery(null)}>Discard edits</button>
      <button className={css.primary} onClick={()=>{
        const next=recovery.timeline, at=bound(recovery.frame,timelineFrames(next)-1);
        apply(next,clipAt(next,at).item.id,at);
        setRecovery(null);
      }}>Restore edits</button>
    </div>
    <a href={back}>Back to review</a>
  </div>;
  return <div className={css.editor}>
    <header className={css.header}>
      {offline||dirty?<a href={back} aria-label="Back to review" onClick={e=>{if(offline&&onExit){e.preventDefault();onExit();}}}>‹</a>
        :<Link href={back} prefetch={false} aria-label="Back to review">‹</Link>}
      {offline&&reels?<select aria-label="Select Reel" value={id} onChange={e=>{location.search='?reel='+encodeURIComponent(e.target.value);}}>
        {reels.map(r=><option key={r.id} value={r.id}>{r.title}</option>)}</select>:<strong>{title}</strong>}
      <span className={css.status}>{dirty?'Unsaved changes':notice||'Saved'}</span>
      <button disabled={!!busy||!dirty} onClick={()=>void save()}>{busy==='Saving'?'Saving…':'Save'}</button>
      {playable&&<a className={css.download} href={jobs(id)+'/download'} download>Download</a>}
      <button className={css.primary} disabled={!!busy||(rendering&&!dirty&&!error)}
        onClick={()=>void save(true)}>{rendering&&!dirty&&!error?'Rendering…':busy==='Rendering'?'Starting…':dirty?'Save & render':'Render'}</button>
    </header>
    {error&&<div className={css.error} role="alert">{error}<button onClick={()=>setError('')}>Dismiss</button></div>}
    <div className={css.work}>
      <aside className={css.shots}>
        <h3>Sequence <span>{t.clips.length}</span></h3>
        {projected.clips.map((s,i)=><button key={s.id} aria-current={i===index} onClick={()=>jump(i)}>
          <img alt="" src={posters.get(s.assetId)} loading="lazy" decoding="async" fetchPriority="low" />
          <span><b>{s.name}</b><small>{seconds(clipFrames(s))}s · {s.overlays.length} {s.overlays.length===1?'layer':'layers'}</small></span>
        </button>)}
        <button className={css.add} onClick={()=>browse('insert')}>＋ Insert after shot {index+1}</button>
      </aside>
      <main className={css.stage}>
        <div className={css.picture}>
          <TimelinePreview timeline={projected} frame={playhead} playing={playing} onFrame={setFrame} onPause={pause} onError={failed} muted={muted}
            baseUrl={assets?.base && sequenceKey===assets.base.key?assets.base.url:undefined}
            renderedUrl={drag?undefined:renderedUrl} sources={assets?.media} poster={posters.get(cursor.item.assetId)}
            selectedId={picker||busy?'':selected} onBoxResize={resizeBox} onTransform={transform}/>
        </div>
        <div className={css.transport}>
          <button title="Previous frame" aria-label="Previous frame" onClick={()=>seek(frame-1)}>‹</button>
          <button className={css.play} aria-label={playing?'Pause':'Play'} onClick={toggle}>{playing?'Ⅱ':'▶'}</button>
          <button title="Next frame" aria-label="Next frame" onClick={()=>seek(frame+1)}>›</button>
          <output>{tc(playhead)} <span>/ {tc(n)}</span></output>
          <button aria-pressed={muted} onClick={()=>setMuted(!muted)}>{muted?'Unmute':'Mute'}</button>
        </div>
      </main>
      <aside className={css.inspector} data-open={mobilePanel||!!picker}>
        <button className={css.collapse} onClick={()=>{setMobilePanel(false);setPicker(null);}}>Done</button>
        {inPresets?<TimelinePresets timeline={t} frame={frame} selected={selected} view={picker} onView={presets}
          chosen={chosen} onChoose={setChosen} onToggle={toggleLayer} onApply={insertPreset}
          onClose={()=>setPicker(null)} offline={offline}/>:
        picker?<TimelineLibrary candidateId={id} mode={picker} offline={offline} onClose={()=>setPicker(null)} onPick={pick}/>:
        <div className={css.settings}>
          <h3>{track?'Audio track':cue?cue.kind+' layer':'Shot '+(index+1)}<span>{seconds(track?track.end-track.start:cue?cue.end-cue.start:clipFrames(clip))}s</span></h3>
          {cue&&<div className={css.presetActions}>
            {cue.kind==='text'&&<button onClick={()=>presets('style')}>Save style</button>}
            <button onClick={()=>presets('component')}>Save component</button>
            <button onClick={()=>presets('presets')}>Presets</button>
          </div>}
          {(!cue||cue.kind==='graphic'||cue.video)&&<h2>{track?.name||cue?.text||clip.name}</h2>}
          {cue?.video?<VideoInspector key={cue.id} cue={cue} length={n} patch={patchCue}
            trim={(edge,d)=>editLayer(cue.id,edge,d)} position={videoIndex} count={videos.length}
            reorder={dir=>apply(changeVideoOrder(t,selected,dir))}/>:
           cue?<TitleInspector key={cue.id} cue={cue} length={n} patch={patchCue} />:
           track?<AudioInspector key={track.id} track={track} length={n} patch={patchSound}
             trim={(edge,d)=>editLayer(track.id,edge,d)} />:
            <>
              <button className={css.replace} onClick={()=>browse('replace')}>Replace footage</button>
              {clip.kind==='video' && clip.sourceFrames>clipFrames(clip) &&
                <label className={css.range}>
                  <span>Slide cut in source<output>{seconds(clip.inFrame)}–{seconds(clip.outFrame)} s</output></span>
                  <input type="range" min={0} step={1} max={clip.sourceFrames-clipFrames(clip)} value={clip.inFrame}
                    aria-label="Slide cut in source" aria-valuetext={seconds(clip.inFrame)+' seconds'}
                    title="Change the part of the video used without moving your cuts or titles"
                    onChange={e=>{
                      const inFrame=Number(e.target.value);
                      const next={...clip,inFrame,outFrame:inFrame+clipFrames(clip)};
                      apply({...t,clips:t.clips.map(c=>c.id===clip.id?next:c)},clip.id,start,'slip-'+clip.id);
                    }}/>
                  <small>Keep this shot at {seconds(clipFrames(clip))}s</small>
                </label>}
              <div className={css.fields}>
                <TimeField name="In · s" value={clip.inFrame} min={0} max={clip.outFrame-1} onSet={v=>trim(clip.id,'in',v-clip.inFrame)}/>
                <TimeField name="Out · s" value={clip.outFrame} min={clip.inFrame+1} max={clip.sourceFrames} onSet={v=>trim(clip.id,'out',v-clip.outFrame)}/>
              </div>
              {clip.kind==='video'&&<Range name="Shot volume" unit="%" min={0} max={100} value={Math.round(volume*100)}
                onSet={v=>patchClip({volume:v/100},clip.id,'level-'+clip.id)}/>}
              <TransformFields shot value={current.clips[index]?.transform??centered}
                change={(v,key)=>patchClip({transform:v},clip.id,key?clip.id+key:'')}/>
              <h3>Layers <span>{projected.clips[index].overlays.length}</span></h3>
              {projected.clips[index].overlays.map(o=><button key={o.id} className={css.layer} onClick={()=>{seek(start+o.start);select(o.id);}}>
                <b>{o.kind==='text'?'T':o.kind==='gradient'?'◒':o.video?'▶':'◩'}</b>{o.text||'Graphic'}</button>)}
              <button onClick={addText}>＋ Text at playhead</button>
            </>}
          {(track||cue)&&<button onClick={()=>select(clip.id)}>Back to shot</button>}
          <button className={css.remove} onClick={remove} disabled={!cue&&!track&&t.clips.length===1}>
            Remove {cue?'layer':track?'track':'shot'}</button>
        </div>}
      </aside>
    </div>
    <div className={css.tools}>
      <button aria-label="Undo" title="Undo (⌘Z)" disabled={!history.past.length} onClick={()=>undo()}>↶</button>
      <button aria-label="Redo" title="Redo (⇧⌘Z)" disabled={!history.future.length} onClick={()=>undo(true)}>↷</button>
      <button onClick={copy} disabled={!!busy||!!drag} title={'Copy selected '+splitTarget+' (⌘C / Ctrl+C)'}
        aria-keyshortcuts="Meta+C Control+C">Copy</button>
      <button onClick={paste} disabled={!clipboard||!!busy||!!drag} title={'Paste '+(copiedKind??'selection')+' at playhead (⌘V / Ctrl+V)'}
        aria-keyshortcuts="Meta+V Control+V">Paste</button>
      <button onClick={split} title={canSplit?'Split selected '+splitTarget+' at playhead (S)':'Position the playhead inside the selected '+splitTarget}
        disabled={!canSplit}>Split {splitTarget}</button>
      {!offline&&<TimelineImport disabled={!!busy||!!drag} onOpen={pause} onInsert={insert}/>}
      <button disabled={t.clips.length>=40||n>=MAX_TIMELINE_FRAMES} onClick={()=>browse('insert')}>＋ Shot</button>
      <button onClick={()=>browse('video')}>＋ Video layer</button>
      <button onClick={addText}>＋ Text</button>
      <button onClick={addGradient}>＋ Gradient</button>
      <button onClick={()=>browse('graphic')}>＋ Graphic</button>
      <button onClick={()=>browse('audio')}>＋ Audio</button>
      <button className={css.presets} aria-pressed={inPresets} title="Reusable styles and components"
        onClick={()=>inPresets?setPicker(null):presets('presets')}>Presets</button>
      <button className={css.mobile} onClick={()=>{setMobilePanel(true);setPicker(null);}}>Inspect</button>
      <button className={css.reset} onClick={()=>{const initial=saved.timelineOriginal;apply(initial,initial.clips[0].id,0);setPicker(null);}}
        disabled={original}>Restore original</button>
    </div>
    {feedback&&<div className={css.feedback} role="status">{feedback.message}</div>}
    <TimelineTracks timeline={t} frame={playhead} selectedId={selected}
      choosing={picker==='component'?chosen:undefined} onToggleLayer={toggleLayer}
      onSeek={seek} onSelect={select} onTrim={trim} onMove={move}
      onLayerEdit={editLayer} onLayerPreview={(key,action,d)=>editLayer(key,action,d,true)}
      onLayerCancel={()=>setDrag(null)}
      posterUrl={id=>posters.get(id)}/>
  </div>;
}

type Transform = NonNullable<TimelineClip['transform']>;
function TransformFields({value:v,change,shot}:{value:Transform;shot?:boolean;change:(v:Transform,key?:string)=>void}){
  return <>
    <h3>Framing <button onClick={()=>change({...centered})}>Reset</button></h3>
    {shot&&<div className={css.presetActions}>
      <button aria-pressed={v.fit!=='contain'} onClick={()=>change({...v,...centered,fit:'cover'})}>Fill frame</button>
      <button aria-pressed={v.fit==='contain'} onClick={()=>change({...v,...centered,fit:'contain'})}>Fit inside</button>
    </div>}
    <Range name="Scale" unit="%" min={10} max={300} value={Math.round(v.scale*100)}
      onSet={scale=>change({...v,scale:scale/100},'scale')}/>
    {shot&&<Range name="Shot opacity" unit="%" min={0} max={100} value={Math.round((v.opacity??1)*100)}
      onSet={opacity=>change({...v,opacity:opacity/100},'opacity')}/>}
    <Range name="Horizontal position" min={0} max={1080} value={v.x} onSet={x=>change({...v,x},'x')}/>
    <Range name="Vertical position" min={0} max={1920} value={v.y} onSet={y=>change({...v,y},'y')}/>
    <p>Drag the picture to move it. Pull a corner to resize.</p>
  </>;
}

function VideoInspector({cue,length,patch,trim,position,count,reorder}:{
  cue:TimelineOverlay;length:number;patch:(p:Partial<TimelineOverlay>,batch?:string)=>void;
  trim:(edge:'in'|'out',d:number)=>void;position:number;count:number;reorder:(dir:1|-1)=>void;
}){
  const v=cue.video!;
  return <>
    {count>1&&position>=0&&<div className={css.presetActions}>
      <button disabled={position===0} onClick={()=>reorder(-1)}>Send backward</button>
      <button disabled={position===count-1} onClick={()=>reorder(1)}>Bring forward</button>
    </div>}
    <TransformFields value={{x:v.x,y:v.y,scale:v.scale}} change={(value,k)=>patch({video:{...v,...value}},k?cue.id+k:'')}/>
    <Range name="Opacity" min={0} max={100} unit="%" value={Math.round(v.opacity*100)}
      onSet={opacity=>patch({video:{...v,opacity:opacity/100}},cue.id+'opacity')}/>
    <Range name="Layer volume" min={0} max={100} unit="%" value={Math.round(v.volume*100)}
      onSet={volume=>patch({video:{...v,volume:volume/100}},cue.id+'volume')}/>
    <div className={css.fields}>
      <TimeField name="Start in Reel · s" value={cue.start} min={Math.max(0,cue.start-v.inFrame)}
        max={cue.end-1} onSet={s=>trim('in',s-cue.start)}/>
      <TimeField name="End in Reel · s" value={cue.end} min={cue.start+1}
        max={Math.min(length,cue.start+v.sourceFrames-v.inFrame)} onSet={s=>trim('out',s-cue.end)}/>
      <TimeField name="Source in · s" value={v.inFrame} min={0} max={v.sourceFrames-1}
        onSet={inFrame=>patch({video:{...v,inFrame},end:Math.min(cue.end,cue.start+v.sourceFrames-inFrame)})}/>
    </div>
  </>;
}

function TitleInspector({cue,length,patch}:{cue:TimelineOverlay;length:number;patch:(p:Partial<TimelineOverlay>,batch?:string)=>void}){
  const box=cue.imageBox;
  const adjust=(key:keyof NonNullable<typeof box>,value:number)=>{
    if(box)patch({imageBox:{...box,[key]:value}},cue.id+'-image-'+key);
  };
  return <>
    {cue.kind==='gradient'?<GradientInspector cue={cue} patch={patch}/>:box?<>
      <Range name="Width" min={50} max={1080} unit=" px" value={box.width} onSet={v=>adjust('width',v)}/>
      <Range name="Horizontal position" min={0} max={1080} value={box.x} onSet={v=>adjust('x',v)}/>
      <Range name="Vertical position" min={0} max={1920} value={box.y} onSet={v=>adjust('y',v)}/>
      <Range name="Opacity" min={0} max={100} unit="%" value={Math.round(box.opacity*100)} onSet={v=>adjust('opacity',v/100)}/>
      <button onClick={()=>patch({imageBox:{...box,x:540,y:960}})}>Centre graphic</button>
    </>:cue.kind==='graphic'?<>
      <p>Converting keeps the wording and timing. It replaces the artwork, including any logo and shading on this layer, with plain text. Undo restores it.</p>
      <button onClick={()=>patch({kind:'text',assetId:undefined,enterFrames:undefined,font:'poppins',weight:700})}>Convert to text</button>
    </>:<TextStyleFields cue={cue} patch={patch}/>}
    <div className={css.fields}>
      <TimeField name="Start in Reel · s" value={cue.start} min={0} max={cue.end-1} onSet={start=>patch({start})}/>
      <TimeField name="End in Reel · s" value={cue.end} min={cue.start+1} max={length} onSet={end=>patch({end})}/>
    </div>
  </>;
}

function AudioInspector({track:a,length,patch,trim}:{
  track:TimelineAudio;length:number;trim:(edge:'in'|'out',delta:number)=>void;
  patch:(p:Partial<TimelineAudio>,batch?:string)=>void}){
  const span=a.end-a.start;
  return <>
    <Range name="Volume" value={Math.round(a.volume*100)} min={0} max={100} unit="%" onSet={v=>patch({volume:v/100},a.id+'volume')}/>
    <div className={css.fields}>
      <TimeField name="Start in Reel · s" value={a.start} min={Math.max(0,a.start-a.inFrame)} max={a.end-1}
        onSet={start=>trim('in',start-a.start)}/>
      <TimeField name="End in Reel · s" value={a.end} min={a.start+1} max={Math.min(length,a.start+a.sourceFrames-a.inFrame)}
        onSet={end=>trim('out',end-a.end)}/>
      <TimeField name="Source in · s" value={a.inFrame} min={0} max={a.sourceFrames-1}
        onSet={inFrame=>patch({inFrame,end:a.start+Math.min(span,a.sourceFrames-inFrame)})}/>
    </div>
    <button onClick={()=>patch({volume:a.volume?0:1})}>{a.volume?'Mute track':'Unmute track'}</button>
    <p>Drag the middle to move audio. Trim the ends to keep the remaining sound in sync.</p>
  </>;
}
