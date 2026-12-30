'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { clipAt, clipFrames, type ReelTimeline, type TimelineOverlay } from '@fr94/reel-timeline';

type Bounds = { top: number; height: number; boxTop?: number; boxHeight?: number };
type Image = Bounds & { url: string };
type Result = Bounds & { key: string; image?: Blob; error?: string };
type Task = { key: string; cue: TimelineOverlay };
const label = (o: TimelineOverlay) => JSON.stringify([o.text,o.font,o.weight,o.italic,o.lineHeight,o.letterSpacing,
  o.color,o.size,o.y,o.background,o.backgroundOpacity,o.outline,o.outlineWidth,o.boxWidth,o.wrap]);

// Render only the visible and upcoming titles. A single worker pulls the newest
// requested style after each result, so dragging a slider never queues old edits.
class TitleCache {
  private worker: Worker;
  private running = '';
  private wanted: Task[] = [];
  private closed = false;
  private failed = false;
  private images = new Map<string, Image>();
  private errors = new Map<string, string>();

  constructor(private update: () => void) {
    this.worker = new Worker(new URL('./caption.worker.ts',import.meta.url));
    this.worker.onerror = () => {
      this.failed = true;
      this.update();
    };
    this.worker.onmessage = (e: MessageEvent<Result>) => {
      const {key,image,top,height,boxTop,boxHeight,error} = e.data;
      if (this.closed) return;
      this.running = '';
      if (error || !image) this.errors.set(key,error || 'Could not preview this title.');
      else {
        const url = URL.createObjectURL(image);
        this.images.set(key,{url,top,height,boxTop,boxHeight});
      }
      this.update();
      this.process();
    };
  }
  get(key: string) { return this.images.get(key); }
  error(key: string) { return this.failed ? 'Unable to start the font preview. Reload Studio.' : this.errors.get(key); }
  request(tasks: Task[]) {
    this.wanted = tasks;
    const active = new Set(tasks.map(x=>x.key));
    for (const [k,image] of this.images) {
      if (this.images.size <= 32) break;
      if (!active.has(k)) { URL.revokeObjectURL(image.url); this.images.delete(k); }
    }
    for (const k of this.errors.keys()) if (!active.has(k)) this.errors.delete(k);
    this.process();
  }
  private process() {
    if (this.closed || this.failed || this.running) return;
    const next = this.wanted.find(({key}) => !this.images.has(key) && !this.errors.has(key));
    if (next) {
      this.running = next.key;
      this.worker.postMessage(next);
    }
  }
  close() {
    this.closed = true;
    this.worker.terminate();
    for (const image of this.images.values()) URL.revokeObjectURL(image.url);
  }
}

export function useCaptionImages(timeline: ReelTimeline, frame: number, onError: (message:string)=>void) {
  const cache = useRef<TitleCache | null>(null);
  const [,refresh] = useState(0);
  const {index, local} = clipAt(timeline,frame);
  const cues = useMemo(() => {
    let at = 0;
    return timeline.clips.slice(index,index+2).flatMap(clip => {
      const entries = clip.overlays.filter(o=>o.kind==='text').map(cue=>({
        key:label(cue),cue,start:at+cue.start,end:at+cue.end,
      }));
      at += clipFrames(clip);
      return entries;
    });
  },[index,timeline]);
  const tasks = cues.filter(t=>t.end>local && t.start<local+90).sort((a,b)=>a.start-b.start);
  const active = tasks.filter(t=>t.start<=local);
  const pending = active.some(t=>!cache.current?.get(t.key));
  const error = active.map(t=>cache.current?.error(t.key)).find(Boolean);
  useEffect(() => {
    if (error) onError(error);
  },[error,onError]);
  useEffect(() => {
    if (tasks.length && !cache.current) cache.current = new TitleCache(()=>refresh(n=>n+1));
    cache.current?.request(tasks);
  });
  useEffect(() => () => { cache.current?.close(); cache.current = null; },[]);
  return {
    pending, error,
    get: (cue: TimelineOverlay) => cache.current?.get(label(cue)),
  };
}
