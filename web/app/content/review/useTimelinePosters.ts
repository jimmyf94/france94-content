import { useEffect, useMemo, useState } from 'react';
import type { TimelineClip } from '@fr94/reel-timeline';

// A missing thumbnail can require a Drive read and FFmpeg. Don't let 40 cuts
// start 40 expensive requests ahead of the media at the playhead.
export function useTimelinePosters(clips:TimelineClip[], stored?:Record<string,string>) {
  const fallbacks = useMemo(()=>JSON.stringify([...new Map(clips.filter(c=>!stored?.[c.assetId]).map(c=>
    [c.assetId,'/api/content-assets/'+c.assetId+(c.kind==='video'?'/poster':'/thumb')] as const))]),[clips,stored]);
  const [loaded,setLoaded]=useState<Map<string,string>>(()=>new Map());
  useEffect(()=>{
    const queue:[string,string][]=JSON.parse(fallbacks);
    const pending=new Set<HTMLImageElement>();
    function next(){
      const entry=queue.shift();
      if(!entry)return;
      const [id,url]=entry;
      const img=new Image();
      pending.add(img);
      img.fetchPriority='low';
      img.onload=()=>{
        pending.delete(img);
        setLoaded(prev=>prev.get(id)===url?prev:new Map(prev).set(id,url));
        next();
      };
      img.onerror=()=>{pending.delete(img);next();};
      img.src=url;
    }
    for(let i=0;i<3;i++)next();
    return ()=>{
      for(const img of pending){img.onload=img.onerror=null;img.removeAttribute('src');}
    };
  },[fallbacks]);
  return useMemo(()=>new Map(clips.map(c=>[c.assetId,stored?.[c.assetId]??loaded.get(c.assetId)])),[clips,stored,loaded]);
}
