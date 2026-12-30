'use client';

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { clipAt, clipFrames, timelineFrames, TIMELINE_FPS as FPS, type ReelTimeline, type TimelineOverlay } from '@fr94/reel-timeline';
import css from './TimelineEditor.module.css';
import { useCaptionImages } from './useCaptionImages';
import { GradientPreview } from './TimelineGradient';
import { TimelineTextBox, type ResizeBox } from './TimelineTextBox';

export const previewUrl = (id: string) => '/api/content-assets/' + encodeURIComponent(id) + '/preview';

function Title({cue,visible,image,editing}: {
  cue:TimelineOverlay; visible:boolean; image?:{url:string;top:number;height:number}; editing:boolean;
}) {
  // Keep the last frame on screen while the user is dragging a slider. Never
  // use a previous title during playback or if the new font failed to load.
  const last = useRef(image);
  useLayoutEffect(()=>{ if(image || !visible || !editing) last.current=image; },[image,visible,editing]);
  const shown = image ?? (visible && editing ? last.current : undefined);
  return shown ? <img alt={cue.text} src={shown.url} style={{ visibility:visible?'visible':'hidden',
    top:shown.top/19.2+'%',height:shown.height/19.2+'%',objectFit:'fill' }}/> : null;
}

function Media({ file, active, play, frame, volume, audio, onError, onReady }: {
  file:string; active:boolean; play:boolean; frame:number; volume:number; audio?:boolean;
  onError: (message:string) => void; onReady?: (ready:boolean) => void;
}) {
  const node = useRef<HTMLMediaElement|null>(null);
  const [failed, setFailed] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const time = frame / FPS;
  useEffect(() => {
    if (failed && active) onError('Media could not load. Check the source or replace the shot.');
  },[failed,active,onError]);
  useLayoutEffect(() => {
    const el = node.current;
    if (!el) return;
    el.volume = volume;
    el.muted = volume === 0;
    if (!active || !play) el.pause();
    if (loaded && Math.abs(el.currentTime - time) > (active && play && !el.paused ? 0.13 : 0.012)) {
      el.currentTime = time;
    }
  },[time,active,loaded,volume,play]);
  useEffect(() => {
    const el = node.current;
    if (!el || !active) return;
    if (failed) { onReady?.(false); return; }
    if (!loaded || el.readyState < 2) onReady?.(false);
    else onReady?.(true);
    if (!play) return;
    let cancelled = false;
    el.play().catch(e => {
      if (!cancelled && e.name !== 'AbortError') onError('Playback paused. Press play to retry or check this file.');
    });
    return () => { cancelled = true; el.pause(); };
  },[active,play,failed,loaded,onError,onReady]);
  const attrs = {
    src:previewUrl(file), preload:'auto', ref:(e: HTMLMediaElement|null) => { node.current = e; },
    onLoadedMetadata: () => setLoaded(true), onError: () => setFailed(true),
    onCanPlay: () => { if (active) onReady?.(true); },
    onPlaying: () => { if (active) onReady?.(true); },
    onWaiting: () => { if (active) onReady?.(false); },
  };
  return audio ? <audio {...attrs} /> :
    <video {...attrs} playsInline muted={volume===0} style={{visibility:active?'visible':'hidden'}} />;
}

export function TimelinePreview({ timeline, frame, playing, onFrame, onPause, onError, muted, selectedId, onBoxResize }: {
  timeline: ReelTimeline; frame: number; playing: boolean; onFrame: (frame:number)=>void;
  onPause:()=>void; onError:(message:string)=>void; muted:boolean;
  selectedId:string; onBoxResize:ResizeBox;
}) {
  const { item, index, local } = clipAt(timeline, frame);
  const [ready,setReady] = useState(false);
  const now = useRef(frame);
  now.current = frame;
  const length = timelineFrames(timeline);
  const captions = useCaptionImages(timeline,frame,onError);
  const selected = !playing && item.overlays.find(o=>o.id===selectedId && o.kind==='text' && local>=o.start && local<o.end);
  const buffering = item.kind === 'video' && !ready;
  const blocked = buffering || captions.pending;
  useEffect(() => {
    if (!playing || blocked) return;
    const initial = now.current, started = performance.now();
    let timer:number;
    function tick(timestamp:number) {
      const f = initial + Math.floor(Math.max(0,timestamp-started)*FPS/1000);
      if (f >= length) { onFrame(length-1); onPause(); return; }
      if (f !== now.current) onFrame(f);
      timer = requestAnimationFrame(tick);
    }
    timer = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(timer);
  },[playing,blocked,length,onFrame,onPause]);
  return <div className={css.screen} aria-label="Reel preview">
    {timeline.clips.slice(index,index+2).map((clip,i) => clip.kind==='image'
      ? <img key={clip.id+clip.assetId} src={previewUrl(clip.assetId)} alt="" style={{visibility:i?'hidden':'visible'}}
          onError={() => { if (!i) onError('Could not load this image.'); }}/>
      : <Media key={clip.id+clip.assetId} file={clip.assetId} active={!i}
          frame={clip.inFrame+(i?0:Math.min(local,clipFrames(clip)-1))} play={playing&&!i&&!captions.pending}
          volume={muted?0:clip.volume} onReady={setReady} onError={onError} />)}
    {timeline.audio.filter(a=>a.end>frame && a.start<frame+FPS*2).map(a=>
      <Media audio key={a.id+a.assetId} file={a.assetId} active={frame>=a.start}
        play={playing&&!blocked} frame={a.inFrame+Math.max(0,frame-a.start)}
        volume={muted?0:a.volume} onError={onError} />)}
    {timeline.clips.slice(index,index+2).flatMap((clip,i)=>clip.overlays.map(o=>{
      const visible = i===0 && local>=o.start && local<o.end;
      if (o.kind==='gradient') return <GradientPreview key={clip.id+':'+o.id} cue={o} visible={visible}/>;
      const offset = Math.max(0, (o.enterFrames ?? 0) - (local-o.start)) * 4.73;
      if (o.kind==='graphic' && o.assetId) {
        const box=o.imageBox;
        return <img key={clip.id+':'+o.id} style={{visibility:visible?'visible':'hidden',
          ...(box ? {inset:'auto',left:box.x/10.8+'%',top:box.y/19.2+'%',width:box.width/10.8+'%',
            height:'100%',maxWidth:'none',opacity:box.opacity,objectFit:'contain',transform:'translate(-50%, -50%)'}
            : {objectFit:'fill',transform:visible && offset ? 'translateY('+offset/19.2+'%)' : undefined})}} src={previewUrl(o.assetId)} alt=""
            onError={()=>{ if(!i) onError('A graphic could not load. Check your connection.'); }}/>;
      }
      return <Title key={clip.id+':'+o.id} cue={o} visible={visible} image={captions.get(o)}
        editing={!playing&&!captions.error}/>;
    }))}
    {selected && !captions.error && <TimelineTextBox key={selected.id} width={selected.boxWidth??920}
      image={captions.get(selected)} onResize={onBoxResize}/>}
    {buffering && <span className={css.buffer}>Loading footage…</span>}
    {!buffering && captions.pending && <span className={css.fontStatus} role="status">
      {captions.error || 'Drawing title…'}</span>}
  </div>;
}
