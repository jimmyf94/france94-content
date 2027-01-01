'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, PointerEvent } from 'react';
import {
  clipFrames, getTimelineLayers, layerDeltaLimits, MAX_TIMELINE_FRAMES, timelineFrames, TIMELINE_FPS,
  type ReelTimeline, type TimelineClip,
} from '@fr94/reel-timeline';
import styles from './TimelineTracks.module.css';

type Edge = 'in' | 'out';
type LayerAction = 'move' | Edge;
type LayerEdit = (id: string, action: LayerAction, deltaFrames: number) => void;
type Props = {
  timeline: ReelTimeline;
  frame: number;
  selectedId: string;
  choosing?: string[];
  onToggleLayer: (id:string)=>void;
  onSeek: (frame: number) => void;
  onSelect: (id: string) => void;
  onTrim: (id: string, edge: Edge, deltaFrames: number) => void;
  onMove: (id: string, toIndex: number) => void;
  onLayerEdit: LayerEdit;
  onLayerPreview?: LayerEdit;
  onLayerCancel?: () => void;
  posterUrl: (assetId: string) => string | undefined;
};

type Shot = { clip: TimelineClip; start: number; end: number; index: number };
type Block = { id: string; label: string; start: number; end: number };
type Action =
  | { kind: 'seek' }
  | { kind: 'layer'; block: Block; action: LayerAction; min: number; max: number }
  | { kind: 'move'; shot: Shot; target: number }
  | { kind: 'trim'; shot: Shot; edge: Edge; min: number; max: number };
type Gesture = Action & { pointer: number; x: number; delta: number };

const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(n, max));
const seconds = (f: number) => (f / TIMELINE_FPS).toFixed(2) + 's';
const rail = 34;

// Keep simultaneous titles and audio selectable even when their timings coincide.
function lanes(blocks: Block[]) {
  const rows: Block[][] = [[]];
  for (const block of blocks.sort((a, b) => a.start - b.start)) {
    const row = rows.find(items => !items.length || items[items.length - 1].end <= block.start);
    if (row) row.push(block);
    else rows.push([block]);
  }
  return rows;
}

function arrange(timeline: ReelTimeline) {
  let end = 0;
  const layers = getTimelineLayers(timeline).map(({ id, start, end, text, kind }) => ({
    id, start, end, kind, label: text.trim() || (kind === 'graphic' ? 'Graphic' : 'Text'),
  }));
  const shots = timeline.clips.map((clip, index) => {
    const start = end;
    end += clipFrames(clip);
    return { clip, index, start, end };
  });
  // Frontmost footage sits on the top lane, even when it starts later.
  const videos:Block[][]=[];
  for(const block of layers.filter(o=>o.kind==='video').reverse()){
    let lane=0;
    videos.forEach((items,i)=>{
      if(items.some(b=>b.start<block.end && block.start<b.end))lane=i+1;
    });
    (videos[lane]??=[]).push(block);
  }
  return {
    shots, videos, titles: lanes(layers.filter(o => o.kind !== 'gradient' && o.kind !== 'video')),
    gradients: lanes(layers.filter(o => o.kind === 'gradient')),
    audio: lanes(timeline.audio.map(a => ({ ...a, label: a.name + (a.volume === 0 ? ' · muted' : '') }))),
  };
}

function TrackIcon({ type }: { type: 'video' | 'videos' | 'titles' | 'gradients' | 'audio' }) {
  const d = {
    videos:'M3 4h18v13H3z M6 20h12 M10 8l5 2.5L10 13z',
    video: 'M3 5h12v14H3z M15 10l6-4v12l-6-4',
    titles: 'M5 8V5h14v3 M12 5v14 M9 19h6',
    gradients: 'M4 20h16 M4 16h16 M4 12h16 M4 8h3 M10 8h4 M17 8h3 M4 4h.1 M12 4h.1 M20 4h.1',
    audio: 'M3 10v4 M7.5 6v12 M12 3v18 M16.5 7v10 M21 10v4',
  }[type];
  return (
    <span className={styles.rail} title={{titles:'Titles and graphics',gradients:'Gradients',audio:'Audio',video:'Footage',videos:'Video layers'}[type]}>
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"
        strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={d} /></svg>
    </span>
  );
}

export function TimelineTracks({
  timeline, frame, selectedId, onSeek, onSelect, onTrim, onMove,
  onLayerEdit, onLayerPreview, onLayerCancel, posterUrl, choosing, onToggleLayer,
}: Props) {
  const viewport = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(640);
  const [zoom, setZoom] = useState(1);
  const [drag, drawGesture] = useState<Gesture | null>(null);
  // Pointer-up and lostpointercapture can arrive together before React paints.
  // Clear the active gesture synchronously to commit or cancel exactly once.
  const gesture = useRef<Gesture | null>(null);
  const scrollTick = useRef<number | null>(null);
  function setDrag(next: Gesture | null) {
    gesture.current = next;
    drawGesture(next);
  }
  const { shots, videos, titles, gradients, audio } = useMemo(() => arrange(timeline), [timeline]);
  useEffect(()=>{
    const root=viewport.current;
    const active=root?.querySelector('[data-selected="true"]');
    if(!root || !active || gesture.current)return;
    const box=root.getBoundingClientRect(), item=active.getBoundingClientRect();
    if(item.top<box.top+25)root.scrollTop+=item.top-box.top-25;
    else if(item.bottom>box.bottom-8)root.scrollTop+=item.bottom-box.bottom+8;
  },[selectedId,videos.length]);
  const total = timelineFrames(timeline);
  const pixels = (Math.max(1, width - rail - 10) / total) * zoom;
  const tick = [1, 3, 6, 15, 30, 60, 90, 150, 300, 600, 900, 1800, 3600]
    .find(step => step * pixels >= 53) ?? total;
  const moving = drag?.kind === 'move' && Math.abs(drag.delta * pixels) >= 4 ? drag : null;
  const trimming = drag?.kind === 'trim' ? drag : null;
  const layer = drag?.kind === 'layer' ? {
    id: drag.block.id,
    start: drag.block.start + (drag.action === 'out' ? 0 : drag.delta),
    end: drag.block.end + (drag.action === 'in' ? 0 : drag.delta),
    verb: drag.action === 'move' ? 'Move' : 'Trim ' + drag.action,
  } : null;
  const selectedBlock = [...videos, ...titles, ...gradients, ...audio].flat().find(b => b.id === selectedId);
  const playX = clamp(frame, 0, total) * pixels;

  useEffect(() => {
    const el = viewport.current!;
    const measure = () => setWidth(el.clientWidth);
    const resize = new ResizeObserver(measure);
    resize.observe(el);
    measure();
    return () => resize.disconnect();
  }, []);

  useEffect(() => {
    const el = viewport.current!;
    if (drag || zoom === 1) return;
    const right = el.scrollLeft + width - rail - 10;
    if (playX < el.scrollLeft || playX > right) el.scrollLeft = Math.max(0, playX - width * .25);
  }, [drag, playX, width, zoom]);

  function localX(clientX: number) {
    const el = viewport.current!;
    return clientX - el.getBoundingClientRect().left - rail + el.scrollLeft;
  }

  function stopScroll() {
    if (scrollTick.current !== null) cancelAnimationFrame(scrollTick.current);
    scrollTick.current = null;
  }
  function cancel(pointer?: number) {
    const active = gesture.current;
    if (!active || (pointer !== undefined && active.pointer !== pointer)) return;
    stopScroll();
    setDrag(null);
    if (active.kind === 'layer') onLayerCancel?.();
  }

  useEffect(() => {
    const blur = () => cancel();
    const key = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape' && gesture.current) { e.preventDefault(); cancel(); }
    };
    window.addEventListener('blur', blur);
    window.addEventListener('keydown', key, true);
    return () => {
      window.removeEventListener('blur', blur);
      window.removeEventListener('keydown', key, true);
    };
  }, [onLayerCancel]);
  useEffect(() => stopScroll, []);

  function begin(e: PointerEvent, action: Action) {
    if (e.button !== 0 || !e.isPrimary || gesture.current) return;
    const x = localX(e.clientX);
    e.currentTarget.setPointerCapture(e.pointerId);
    setDrag({ ...action, pointer: e.pointerId, x, delta: 0 });
    if (action.kind === 'seek') onSeek(clamp(Math.round(x / pixels), 0, total - 1));
    else if (action.kind === 'layer') {
      const { start, end, id } = action.block;
      onSeek(action.action === 'move' ? clamp(Math.floor(x / pixels), start, end - 1)
        : action.action === 'in' ? start : end - 1);
      onSelect(id);
    } else {
      const { start, end, clip } = action.shot;
      onSeek(action.kind === 'move' ? clamp(Math.floor(x / pixels), start, end - 1)
        : action.edge === 'in' ? start : end - 1);
      onSelect(clip.id);
    }
  }

  // Continue scrolling even when a zoomed-in drag pauses at the viewport edge.
  function autoScroll(clientX: number) {
    const el = viewport.current;
    if (!gesture.current || !el || zoom === 1) return;
    const bounds = el.getBoundingClientRect();
    const dx = Math.max(0, clientX - bounds.right + 24) - Math.max(0, bounds.left + rail + 24 - clientX);
    if (!dx) return;
    scrollTick.current = requestAnimationFrame(() => {
      scrollTick.current = null;
      const before = el.scrollLeft;
      el.scrollLeft += clamp(Math.sign(dx) * Math.ceil(Math.abs(dx) / 2), -18, 18);
      if (before === el.scrollLeft || !gesture.current) return;
      update(clientX, gesture.current.pointer);
    });
  }

  // Preview relative to the original item and create just one undo step on release.
  function update(clientX: number, pointer: number, commit = false) {
    const drag = gesture.current;
    if (!drag || pointer !== drag.pointer) return;
    stopScroll();
    if (!commit) autoScroll(clientX);
    const x = localX(clientX);
    const delta = Math.round((x - drag.x) / pixels);
    if (commit) setDrag(null);
    if (drag.kind === 'seek') {
      onSeek(clamp(Math.round(x / pixels), 0, total - 1));
    } else if (drag.kind === 'layer') {
      const { block, action, min, max } = drag;
      const click = action === 'move' && Math.abs(x - drag.x) < 3 && !drag.delta;
      const bounded = clamp(click ? 0 : delta, min, max);
      if (commit) {
        if (bounded) onLayerEdit(block.id, action, bounded);
        else onLayerCancel?.();
      } else if (bounded !== drag.delta) {
        setDrag({ ...drag, delta: bounded });
        onLayerPreview?.(block.id, action, bounded);
      }
    } else if (drag.kind === 'move') {
      // Drop either side of the midpoint of the neighbouring shot.
      const target = Math.abs(x - drag.x) < 4 ? drag.shot.index : shots.filter(s => {
        const midpoint = ((s.start + s.end) / 2) * pixels;
        return s.index < drag.shot.index ? x > midpoint : s.index > drag.shot.index && x >= midpoint;
      }).length;
      if (!commit) setDrag({ ...drag, delta, target });
      else if (target !== drag.shot.index) onMove(drag.shot.clip.id, target);
    } else {
      const bounded = clamp(delta, drag.min, drag.max);
      if (!commit) setDrag({ ...drag, delta: bounded });
      else if (bounded) onTrim(drag.shot.clip.id, drag.edge, bounded);
    }
  }

  function keyboard(e: KeyboardEvent, fn: (delta: number) => void) {
    const dir = e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0;
    if (!dir) return;
    e.preventDefault();
    e.stopPropagation();
    fn(dir * (e.shiftKey ? TIMELINE_FPS : 1));
  }

  function handle(shot: Shot, edge: Edge) {
    const { clip } = shot;
    const left = edge === 'in';
    const room = MAX_TIMELINE_FRAMES - total;
    const at = left ? clip.inFrame : clip.outFrame;
    const min = left ? -Math.min(clip.inFrame, room) : 1 - clipFrames(clip);
    const max = left ? clipFrames(clip) - 1 : Math.min(clip.sourceFrames - clip.outFrame, room);
    const label = 'Trim ' + edge + ' · ' + clip.name;
    return (
      <span className={styles.handle} data-edge={edge} role="slider" tabIndex={0} key={edge}
        aria-label={label} aria-valuemin={at + min} aria-valuemax={at + max} aria-valuenow={at}
        aria-valuetext={seconds(at)} title={label + ' · Arrow keys adjust one frame'}
        onPointerDown={e => begin(e, { kind: 'trim', shot, edge, min, max })}
        onKeyDown={e => keyboard(e, d => {
          const change = clamp(d, min, max);
          if (change) onTrim(clip.id, edge, change);
        })} />
    );
  }

  function layerHandle(block: Block, edge: Edge, value: number) {
    const at = edge === 'in' ? block.start : block.end;
    const { min, max } = layerDeltaLimits(timeline, block.id, edge);
    const label = 'Trim ' + edge + ' · ' + block.label;
    return (
      <span className={styles.handle} data-edge={edge} role="slider" tabIndex={0} key={edge}
        aria-label={label} aria-valuemin={at + min} aria-valuemax={at + max} aria-valuenow={value}
        aria-valuetext={seconds(value)} title={label + ' · Drag or use arrow keys'}
        onPointerDown={e => begin(e, { kind: 'layer', block, action: edge, min, max })}
        onKeyDown={e => keyboard(e, d => {
          const change = clamp(d, min, max);
          if (change) onLayerEdit(block.id, edge, change);
        })} />
    );
  }

  function blockItem(block: Block) {
    const { id, label } = block;
    const picking = choosing && !timeline.audio.some(a=>a.id===id);
    const selected = picking ? choosing.includes(id) : id === selectedId;
    const active = id === layer?.id;
    const { start, end } = active ? layer : block;
    const width = Math.max(2, (end - start) * pixels - 2);
    return (
      <div key={id} className={styles.item} data-drag={active} data-selected={selected}
        data-small={width < 44} data-head={width < 44 && start * pixels < 11} style={{ left: start * pixels, width }}>
        {active && <span className={styles.ghost} aria-hidden="true"
          style={{ left: (block.start - start) * pixels, width: Math.max(2, (block.end - block.start) * pixels - 2) }} />}
        <button type="button" className={styles.block} aria-pressed={selected}
          title={label + ' · ' + seconds(start) + ' – ' + seconds(end) +
            (picking ? ' · Click to include or remove' : ' · Drag to move or use Option + arrow keys')}
          onPointerDown={e => !picking && begin(e, {
            kind: 'layer', action: 'move', block, ...layerDeltaLimits(timeline, id, 'move'),
          })}
          onClick={e => {
            if (picking) { onToggleLayer(id); return; }
            if (e.detail) return;
            onSeek(frame >= start && frame < end ? frame : start);
            onSelect(id);
          }}
          onKeyDown={e => !picking && keyboard(e, d => {
            if (e.altKey) {
              const { min, max } = layerDeltaLimits(timeline, id, 'move');
              const change = clamp(d, min, max);
              if (change) onLayerEdit(id, 'move', change);
            } else {
              onSeek(clamp(frame + d, 0, total - 1));
              onSelect(id);
            }
          })}>{label}</button>
        {selected && !picking && layerHandle(block, 'in', start)}
        {selected && !picking && layerHandle(block, 'out', end)}
      </div>
    );
  }

  function blocks(type: 'videos' | 'titles' | 'gradients' | 'audio', rows: Block[][]) {
    return (
      <div className={styles.row} data-track={type}>
        <TrackIcon type={type} />
        <div className={styles.content}>
          {rows.map((items, i) => (
            <div className={styles.lane} key={i}>
              {items.map(blockItem)}
            </div>
          ))}
        </div>
      </div>
    );
  }

  return (
    <section className={styles.tracks} aria-label="Timeline">
      <div className={styles.tools}>
        <span aria-live="polite">
          {choosing ? choosing.length+' selected · Click layers to add or remove' :
            layer ? layer.verb + ' · ' + seconds(layer.start) + ' – ' + seconds(layer.end) +
            ' · ' + seconds(layer.end - layer.start)
            : trimming ? 'Trim ' + trimming.edge + ' · ' +
            seconds(clipFrames(trimming.shot.clip) + (trimming.edge === 'in' ? -1 : 1) * trimming.delta)
            : moving ? 'Move to shot ' + (moving.target + 1)
              : selectedBlock ? <>{seconds(selectedBlock.start)} – {seconds(selectedBlock.end)}
                <span className={styles.hint}>Drag to move · Pull edges to trim · S to split</span></>
              : shots.length + (shots.length === 1 ? ' shot' : ' shots') + ' · ' + seconds(total)}
        </span>
        <button type="button" disabled={zoom === 1} aria-label="Zoom out" onClick={() => setZoom(Math.max(1, zoom / 2))}>−</button>
        <button type="button" title="Fit timeline" onClick={() => setZoom(1)}>{zoom === 1 ? 'Fit' : zoom + '×'}</button>
        <button type="button" disabled={zoom >= 32} aria-label="Zoom in" onClick={() => setZoom(zoom * 2)}>+</button>
      </div>
      <div className={styles.viewport} ref={viewport}
        onPointerMove={e => update(e.clientX, e.pointerId)} onPointerUp={e => update(e.clientX, e.pointerId, true)}
        onPointerCancel={e => cancel(e.pointerId)} onLostPointerCapture={e => cancel(e.pointerId)}>
        <div className={styles.strip} style={{ width: total * pixels + rail + 10 }}>
          <div className={styles.scale}>
            <span className={styles.rail} />
            <div role="slider" tabIndex={0} className={styles.ruler} aria-label="Playhead"
              aria-valuenow={clamp(frame, 0, total - 1)} aria-valuemin={0} aria-valuemax={total - 1}
              aria-valuetext={seconds(frame)} onPointerDown={e => begin(e, { kind: 'seek' })}
              onKeyDown={e => keyboard(e, d => onSeek(clamp(frame + d, 0, total - 1)))}
              style={{ backgroundSize: tick * pixels / 5 + 'px 4px' }}>
              {Array.from({ length: Math.ceil(total / tick) }, (_, n) =>
                <span key={n} style={{ left: n * tick * pixels }}>
                  {+(n * tick / TIMELINE_FPS).toFixed(2)}s
                </span>)}
            </div>
          </div>
          {videos.length>0 && blocks('videos', videos)}
          <div className={styles.row} data-track="video">
            <TrackIcon type="video" />
            <div className={styles.content}>
              {shots.map(s => {
                const { clip, start, end, index } = s;
                const cut = trimming?.shot.clip.id === clip.id ? trimming : null;
                const from = start + (cut?.edge === 'in' ? cut.delta : 0);
                const to = end + (cut?.edge === 'out' ? cut.delta : 0);
                const selected = selectedId === clip.id;
                const widthPx = (to - from) * pixels;
                const floating = moving?.shot.clip.id === clip.id;
                const label = clip.name.replace(/\.[a-z0-9]{2,5}$/i, '');
                const poster = posterUrl(clip.assetId);
                return (
                  <div className={styles.shot} key={clip.id} data-selected={selected} data-drag={floating || !!cut}
                    style={{ left: (from + (floating ? moving.delta : 0)) * pixels, width: Math.max(2, widthPx - 2) }}>
                    <button type="button" className={styles.film} aria-pressed={selected}
                      aria-label={'Shot ' + (index + 1) + ', ' + label + ', ' + seconds(end - start)}
                      title={label + ' · Drag to reorder or use Option + arrow keys'}
                      style={{ backgroundImage: poster ? 'url(' + JSON.stringify(poster) + ')' : undefined }}
                      onPointerDown={e => begin(e, { kind: 'move', shot: s, target: index })}
                      onClick={e => { if (!e.detail) { onSeek(start); onSelect(clip.id); } }}
                      onKeyDown={e => keyboard(e, d => {
                        if (e.altKey) onMove(clip.id, clamp(index + Math.sign(d), 0, shots.length - 1));
                        else onSeek(clamp(frame + d, 0, total - 1));
                      })}>
                      {widthPx > 40 && <span>{label}</span>}
                      {widthPx > 67 && <small>{seconds(to - from)}</small>}
                    </button>
                    {selected && handle(s, 'in')}
                    {selected && handle(s, 'out')}
                  </div>
                );
              })}
              {moving && moving.target !== moving.shot.index &&
                <div className={styles.drop} style={{ left: pixels * (moving.target < moving.shot.index
                  ? shots[moving.target].start : shots[moving.target].end) }} />}
            </div>
          </div>
          {blocks('titles', titles)}
          {gradients[0].length > 0 && blocks('gradients', gradients)}
          {blocks('audio', audio)}
          <div className={styles.cursor} style={{ left: rail + playX }} aria-hidden="true" />
        </div>
      </div>
    </section>
  );
}
