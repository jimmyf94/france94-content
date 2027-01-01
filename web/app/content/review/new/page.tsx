'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { clipFrames, timelineFrames, MAX_PREVIEW_SOURCE_SECONDS, TIMELINE_FPS, type TimelineSource } from '@fr94/reel-timeline';
import { newReelTimeline } from '@/lib/new-reel';
import { assetImageStillUrl, assetVideoPosterUrl } from '@/lib/asset-media-urls';
import { TimelineImport } from '../TimelineImport';
import { TimelineLibrary } from '../TimelineLibrary';
import type { PlaybackAssets } from '@/lib/timeline-playback';
import { mergePreviews } from '../unsavedPreviews';
import { getImportPreviews } from '../uploadReelAsset';
import css from './NewReel.module.css';

export default function NewReel() {
  const router=useRouter();
  const [title,setTitle]=useState('');
  const [shots,setShots]=useState<TimelineSource[]>([]);
  const [previews,setPreviews]=useState<PlaybackAssets>({media:{},posters:{}});
  const videos=shots.filter(s=>s.kind==='video');
  const ready=videos.filter(s=>previews.media[s.assetId]).length;
  const pending=videos.filter(s=>!previews.media[s.assetId] && s.sourceFrames<=MAX_PREVIEW_SOURCE_SECONDS*TIMELINE_FPS)
    .map(s=>s.assetId).sort().join(',');
  useEffect(()=>{
    if(!pending)return;
    const abort=new AbortController();
    let remaining=8;
    const timer=setInterval(async()=>{
      if(--remaining<=0)clearInterval(timer);
      if(document.hidden)return;
      try{
        const prepared=await getImportPreviews(pending.split(','),abort.signal);
        if(!abort.signal.aborted && Object.keys(prepared.media).length)setPreviews(current=>mergePreviews(current,prepared));
      }catch{/* Originals remain available. */}
    },10_000);
    return ()=>{clearInterval(timer);abort.abort();};
  },[pending]);
  const [library,setLibrary]=useState(false);
  const [error,setError]=useState('');
  const [busy,setBusy]=useState(false);
  const timeline=shots.length?newReelTimeline(shots):null;
  const seconds=(n:number)=>(n/TIMELINE_FPS).toFixed(1)+'s';
  function add(sources:TimelineSource[],prepared?:PlaybackAssets){
    const next=[...shots,...sources];
    if(next.length>40)throw new Error('Choose up to 40 shots.');
    newReelTimeline(next);
    setError('');setShots(next);
    if(prepared)setPreviews(current=>mergePreviews(current,prepared));
    if(!title && !shots.length) setTitle(sources[0].name.replace(/\.[^.]+$/,'').slice(0,160));
  }
  async function create(){
    if(!timeline || !title.trim() || busy)return;
    setBusy(true);setError('');
    try{
      const response=await fetch('/api/content-review/reels',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({title:title.trim(),assetIds:shots.map(s=>s.assetId)})});
      const result=await response.json().catch(()=>null);
      if(!response.ok||!result?.id)throw new Error(result?.error||'Could not create your draft.');
      router.replace('/content/review/'+encodeURIComponent(result.id)+'/edit');
    }catch(e){setError((e as Error).message);setBusy(false);}
  }
  return <main className={css.page}>
    <section className={css.content}>
      <Link href="/content/review" prefetch={false}>‹ Review</Link>
      <header><h1>New Reel</h1><span>9 : 16 · 1080 × 1920 · 30 fps</span></header>
      <label>Reel title<input value={title} disabled={busy} maxLength={160} placeholder="Untitled Reel"
        onChange={e=>setTitle(e.target.value)}/></label>
      <div className={css.drop}>
        <strong>Drop videos or photos here</strong>
        <span>MP4, MOV, WebM, JPG, PNG, WebP or AVIF · 300 MiB per file</span>
        <div>
          <TimelineImport initial disabled={busy} onInsert={(items,prepared)=>add(items.map(i=>i.source),prepared)}/>
          <button type="button" disabled={busy||shots.length>=40} onClick={()=>setLibrary(true)}>Browse library</button>
        </div>
      </div>
      {timeline && <>
        <header><b>Sequence · {shots.length} / 40</b><span>{seconds(timelineFrames(timeline))} / 120s</span></header>
        {videos.length>0 && <p role="status">Lightweight previews ready · {ready}/{videos.length}
          {ready<videos.length && ' · Other clips can use originals.'}</p>}
        {timeline.clips.some(c=>c.kind==='video'&&clipFrames(c)<c.sourceFrames) &&
          <p>Longer clips have been trimmed to fit two minutes. You can adjust the cuts in the editor.</p>}
        <ol>{timeline.clips.map((clip,i)=><li key={clip.id}>
          <span>{i+1}</span><img alt="" src={previews.posters[clip.assetId]??
            (clip.kind==='video'?assetVideoPosterUrl(clip.assetId):assetImageStillUrl(clip.assetId))}/>
          <b>{clip.name}</b><span>{seconds(clipFrames(clip))}</span>
          {([-1,1] as const).map(d=><button key={d} disabled={busy||!shots[i+d]} aria-label={'Move shot '+(i+1)+(d<0?' up':' down')}
            onClick={()=>{const list=shots.slice();list.splice(i+d,0,...list.splice(i,1));setShots(list);}}>{d<0?'↑':'↓'}</button>)}
          <button disabled={busy} aria-label={'Remove shot '+(i+1)} onClick={()=>setShots(shots.filter((_,j)=>i!==j))}>×</button>
        </li>)}</ol>
      </>}
      <p>Start with your main footage. Add transparent WebM layers, text, presets and audio in the editor.</p>
      {error && <p role="alert">{error}</p>}
      <footer><span>Saved to Review as a draft</span>
        <button className={css.primary} disabled={busy||!title.trim()||!timeline} onClick={create}>
          {busy?'Creating…':'Create draft →'}</button></footer>
    </section>
    {library && <aside>
      <TimelineLibrary mode="insert" candidateId="new" onClose={()=>setLibrary(false)}
        onPick={(source,prepared)=>{setLibrary(false);try{add([source],prepared);}catch(e){setError((e as Error).message);}}}/>
    </aside>}
  </main>;
}
