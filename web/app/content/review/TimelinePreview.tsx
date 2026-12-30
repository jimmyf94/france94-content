'use client';

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { clipAt, clipFrames, timelineFrames, TIMELINE_FPS as FPS, type ReelTimeline, type TimelineOverlay } from '@fr94/reel-timeline';
import css from './TimelineEditor.module.css';

export const previewUrl = (id: string) => '/api/content-assets/' + encodeURIComponent(id) + '/preview';

function Caption({ cue }: {cue: TimelineOverlay}) {
  const block = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = block.current;
    if (!el) return;
    const resize = () => {
      const area = el.parentElement?.clientWidth || 1;
      el.style.fontSize = cue.size * area / 1080 + 'px';
      const ratio = Math.min(1, area * 920 / 1080 / Math.max(el.scrollWidth, 1));
      el.style.fontSize = cue.size * ratio * area / 1080 + 'px';
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(el.parentElement!);
    return () => observer.disconnect();
  }, [cue]);
  return <div ref={block} className={css.caption} style={{ color:cue.color,top:cue.y / 19.2 + '%' }}>{cue.text}</div>;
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

export function TimelinePreview({ timeline, frame, playing, onFrame, onPause, onError, muted }: {
  timeline: ReelTimeline; frame: number; playing: boolean; onFrame: (frame:number)=>void;
  onPause:()=>void; onError:(message:string)=>void; muted:boolean;
}) {
  const { item, index, local } = clipAt(timeline, frame);
  const [ready,setReady] = useState(false);
  const now = useRef(frame);
  now.current = frame;
  const length = timelineFrames(timeline);
  const blocked = item.kind === 'video' && !ready;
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
          frame={clip.inFrame+(i?0:Math.min(local,clipFrames(clip)-1))} play={playing&&!i}
          volume={muted?0:clip.volume} onReady={setReady} onError={onError} />)}
    {timeline.audio.filter(a=>a.end>frame && a.start<frame+FPS*2).map(a=>
      <Media audio key={a.id+a.assetId} file={a.assetId} active={frame>=a.start}
        play={playing&&!blocked} frame={a.inFrame+Math.max(0,frame-a.start)}
        volume={muted?0:a.volume} onError={onError} />)}
    {timeline.clips.slice(index,index+2).flatMap((clip,i)=>clip.overlays.map(o=>{
      const visible = i===0 && local>=o.start && local<o.end;
      const offset = Math.max(0, (o.enterFrames ?? 0) - (local-o.start)) * 4.73;
      return o.kind==='graphic' && o.assetId
        ? <img key={o.id} style={{visibility:visible?'visible':'hidden',
          transform:visible && offset ? 'translateY('+offset/19.2+'%)' : undefined}} src={previewUrl(o.assetId)} alt=""
            onError={()=>{ if(!i) onError('A graphic could not load. Check your connection.'); }}/>
        : visible ? <Caption key={o.id} cue={o} /> : null;
    }))}
    {blocked && <span className={css.buffer}>Loading footage…</span>}
  </div>;
}
