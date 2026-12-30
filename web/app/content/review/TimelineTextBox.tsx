'use client';

import { useLayoutEffect, useRef, type PointerEvent } from 'react';
import css from './TimelineTextBox.module.css';

export type ResizeBox = (width:number, phase:'preview'|'commit'|'cancel')=>void;
type Bounds = {boxTop?:number;boxHeight?:number};
const clamp = (width:number)=>Math.min(1000,Math.max(200,Math.round(width)));

export function TimelineTextBox({width,image,onResize}:{
  width:number;image?:Bounds;onResize:ResizeBox;
}) {
  // Retain the handles (and pointer capture) while the worker reflows the title.
  const last = useRef(image);
  const drag = useRef<{id:number;x:number;width:number;scale:number}|null>(null);
  const resize = useRef(onResize);
  useLayoutEffect(()=>{
    if(image)last.current=image;
    resize.current=onResize;
  },[onResize,image]);
  useLayoutEffect(()=>{
    function cancel(){
      if(!drag.current)return;
      drag.current=null;
      resize.current(0,'cancel');
    }
    function escape(e:KeyboardEvent){
      if(e.key==='Escape' && drag.current){e.preventDefault();cancel();}
    }
    window.addEventListener('keydown',escape,true);
    window.addEventListener('blur',cancel);
    return ()=>{
      window.removeEventListener('keydown',escape,true);
      window.removeEventListener('blur',cancel);
      cancel();
    };
  },[]);
  const {boxTop,boxHeight}=image??last.current??{};
  if(boxTop==null||boxHeight==null)return null;
  function change(e:PointerEvent<HTMLDivElement>,phase:'preview'|'commit'|'cancel'){
    const start=drag.current;
    if(!start||start.id!==e.pointerId)return;
    const value=clamp(start.width+(e.clientX-start.x)*start.scale);
    if(phase!=='preview')drag.current=null;
    onResize(value,phase==='commit'&&value===start.width?'cancel':phase);
  }
  function handle(side:-1|1){
    return <div role="slider" tabIndex={0} className={css.handle} data-side={side}
      aria-label={'Resize text box '+(side===-1?'left':'right')} aria-valuenow={width}
      aria-valuemin={200} aria-valuemax={1000} aria-valuetext={width+' pixels'}
      title="Drag to change text width"
      onKeyDown={e=>{
        if(e.key!=='ArrowLeft' && e.key!=='ArrowRight')return;
        e.preventDefault();
        if(!drag.current)onResize(clamp(width+(e.key==='ArrowRight'?1:-1)*side*(e.shiftKey?50:10)),'commit');
      }}
      onPointerDown={e=>{
        if(drag.current||!e.isPrimary||e.button!==0)return;
        e.preventDefault();
        const screen=e.currentTarget.parentElement!.parentElement!;
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.current={id:e.pointerId,x:e.clientX,width,scale:side*2*1080/screen.getBoundingClientRect().width};
      }}
      onPointerMove={e=>change(e,'preview')} onPointerUp={e=>change(e,'commit')}
      onPointerCancel={e=>change(e,'cancel')} onLostPointerCapture={e=>change(e,'cancel')}/>;
  }
  return <div className={css.box} style={{width:width/10.8+'%',left:(1080-width)/21.6+'%',
    top:boxTop/19.2+'%',height:boxHeight/19.2+'%'}}>
    {handle(-1)}{handle(1)}
  </div>;
}
