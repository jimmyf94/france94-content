'use client';

import { useLayoutEffect, useRef, type CSSProperties, type PointerEvent } from 'react';
import { centered } from '@/lib/reel-insert';
import type { TimelineClip } from '@fr94/reel-timeline';
import css from './TimelineTransform.module.css';

type Transform = NonNullable<TimelineClip['transform']>;
export type TransformChange = (t:typeof centered,phase:'preview'|'commit'|'cancel')=>void;
const clamp=(v:number,lo:number,hi:number)=>Math.max(lo,Math.min(v,hi));
export function mediaStyle({x,y,scale,fit='cover',opacity}:Transform=centered):CSSProperties {
  return {inset:'auto',left:x/10.8+'%',top:y/19.2+'%',objectFit:fit,opacity,
    transform:'translate(-50%, -50%) scale('+scale+')'};
}

type Gesture = {id:number;startX:number;startY:number;unit:number;
  origin:typeof centered;direction?:[number,number]};

export function TimelineTransform({value,ratio=9/16,onChange,shot}:{
  value:Transform;ratio?:number;onChange:TransformChange;shot:boolean;
}){
  const gesture=useRef<Gesture|null>(null);
  const notify=useRef(onChange);
  useLayoutEffect(()=>{notify.current=onChange;});
  useLayoutEffect(()=>{
    function cancel(){
      if(!gesture.current)return;
      gesture.current=null;
      notify.current(centered,'cancel');
    }
    function escape(e:KeyboardEvent){
      if(e.key==='Escape' && gesture.current){e.preventDefault();cancel();}
    }
    window.addEventListener('keydown',escape,true);
    window.addEventListener('blur',cancel);
    return ()=>{
      window.removeEventListener('keydown',escape,true);
      window.removeEventListener('blur',cancel);
      cancel();
    };
  },[]);
  const {x,y,scale}=value;
  const w=value.fit==='contain'?Math.min(1080,1920*ratio):1080;
  const h=value.fit==='contain'?Math.min(1920,1080/ratio):1920;
  const left=Math.max(0,x-w*scale/2),top=Math.max(0,y-h*scale/2);
  const right=Math.min(1080,x+w*scale/2),bottom=Math.min(1920,y+h*scale/2);
  function begin(e:PointerEvent<HTMLDivElement>){
    if(gesture.current||e.button!==0)return;
    const corner=(e.target as HTMLElement).dataset.corner;
    const bounds=e.currentTarget.parentElement!.getBoundingClientRect();
    const direction:[number,number]|undefined=corner?
      [(corner.endsWith('w')?-1:1)*w/2,(corner.startsWith('n')?-1:1)*h/2]:undefined;
    gesture.current={id:e.pointerId,startX:e.clientX,startY:e.clientY,unit:1080/bounds.width,
      origin:{x,y,scale},direction};
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
  }
  function change(e:PointerEvent<HTMLDivElement>,phase:'preview'|'commit'|'cancel'){
    const g=gesture.current;
    if(!g||g.id!==e.pointerId)return;
    if(phase!=='preview')gesture.current=null;
    const dx=(e.clientX-g.startX)*g.unit,dy=(e.clientY-g.startY)*g.unit;
    const t={...g.origin};
    if(g.direction){
      const [a,b]=g.direction;
      t.scale=clamp(Math.round(100*(t.scale+(dx*a+dy*b)/(a*a+b*b)))/100,0.1,3);
    }else{
      t.x=clamp(Math.round(t.x+dx),0,1080);
      t.y=clamp(Math.round(t.y+dy),0,1920);
    }
    onChange(t,phase==='commit'&&!dx&&!dy?'cancel':phase);
  }
  return <div className={css.box} title={shot?'Move shot':'Move video layer'}
    data-plain={shot && x===540 && y===960 && scale===1 && value.fit!=='contain'}
    style={{left:left/10.8+'%',top:top/19.2+'%',width:(right-left)/10.8+'%',height:(bottom-top)/19.2+'%'}}
    onPointerDown={begin} onPointerMove={e=>change(e,'preview')} onPointerUp={e=>change(e,'commit')}
    onPointerCancel={e=>change(e,'cancel')} onLostPointerCapture={e=>change(e,'cancel')}>
    {['nw','ne','se','sw'].map(c=><span key={c} title="Resize" data-corner={c}/>)}
  </div>;
}
