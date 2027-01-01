'use client';

import { useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { TIMELINE_FPS as FPS } from '@fr94/reel-timeline';
import css from './TimelineEditor.module.css';

// Let the exported video own its media clock including audio, network stalls,
// scrubbing and the end of playback. Never seek it in response to its own ticks.
export function RenderedPreview({url,playing,muted,frame,frames,onFrame,onPause,onFail,onError,poster,style,onBuffer}:{
  style?:CSSProperties;
  onBuffer?:(waiting:boolean)=>void;
  url:string; playing:boolean; muted:boolean; frame:number; frames:number; poster?:string;
  onFrame:(frame:number)=>void; onPause:()=>void; onFail:()=>void; onError:(message:string)=>void;
}){
  const node=useRef<HTMLVideoElement>(null);
  const [pending,setPending]=useState(true);
  useLayoutEffect(()=>{onBuffer?.(pending);},[pending,onBuffer]);
  const time=useRef(frame);
  time.current=frame;
  useLayoutEffect(()=>{
    const el=node.current!;
    el.src=url;
    return ()=>{el.pause();el.removeAttribute('src');el.load();};
  },[url]);
  useLayoutEffect(()=>{
    const el=node.current!;
    if(playing||!el.readyState)return;
    const seek=()=>{
      if(Math.abs(el.currentTime-frame/FPS)>0.012)el.currentTime=frame/FPS;
    };
    if(!el.seeking){seek();return;}
    // Latest seek wins without issuing a new range request on every drag tick.
    el.addEventListener('seeked',seek,{once:true});
    return ()=>el.removeEventListener('seeked',seek);
  },[frame,playing]);
  useLayoutEffect(()=>{
    const el=node.current!;
    if(!playing){el.pause();return;}
    let live=true, handle=0;
    if(el.readyState && Math.abs(el.currentTime-time.current/FPS)>.012)el.currentTime=time.current/FPS;
    function tick(){
      const next=Math.min(frames-1,Math.floor(el.currentTime*FPS));
      if(!el.seeking && time.current!==next)onFrame(next);
      handle=requestAnimationFrame(tick);
    }
    el.play().then(()=>{
      if(live)handle=requestAnimationFrame(tick);
    }).catch(err=>{
      if(!live||err.name==='AbortError')return;
      if(err.name==='NotAllowedError')onError('Press play again or mute to start playback.');
      else onFail();
    });
    return ()=>{live=false;cancelAnimationFrame(handle);el.pause();};
  },[playing,frames,onFrame,onFail,onError]);
  return <>
    <video ref={node} muted={muted} playsInline preload="auto" poster={poster} style={style}
      onLoadedMetadata={e=>{if(time.current>0)e.currentTarget.currentTime=time.current/FPS;}}
      onWaiting={()=>setPending(true)} onPlaying={()=>setPending(false)} onCanPlay={()=>setPending(false)}
      onLoadedData={()=>setPending(false)} onSeeked={()=>setPending(false)}
      onError={onFail} onEnded={()=>{onPause();onFrame(frames-1);}}/>
    {pending&&<span className={css.buffer}>Loading preview…</span>}
  </>;
}
