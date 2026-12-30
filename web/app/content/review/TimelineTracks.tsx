'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, PointerEvent } from 'react';
import {
  clipFrames, MAX_TIMELINE_FRAMES, timelineFrames, TIMELINE_FPS,
  type ReelTimeline, type TimelineClip,
} from '@fr94/reel-timeline';
import styles from './TimelineTracks.module.css';

type Edge = 'in' | 'out';
type Props = {
  timeline: ReelTimeline;
  frame: number;
  selectedId: string;
  onSeek: (frame: number) => void;
  onSelect: (id: string) => void;
  onTrim: (id: string, edge: Edge, deltaFrames: number) => void;
  onMove: (id: string, toIndex: number) => void;
  posterUrl: (assetId: string) => string;
};

type Shot = { clip: TimelineClip; start: number; end: number; index: number };
type Block = { id: string; label: string; start: number; end: number };
type Action =
  | { kind: 'seek' }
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
  const titles: Block[] = [];
  const shots = timeline.clips.map((clip, index) => {
    const start = end;
    end += clipFrames(clip);
    for (const cue of clip.overlays) {
      titles.push({
        id: cue.id, start: start + cue.start, end: start + cue.end,
        label: cue.text.trim() || (cue.kind === 'graphic' ? 'Graphic' : 'Text'),
      });
    }
    return { clip, index, start, end };
  });
  return {
    shots, titles: lanes(titles),
    audio: lanes(timeline.audio.map(a => ({ ...a, label: a.name + (a.volume === 0 ? ' · muted' : '') }))),
  };
}

function TrackIcon({ type }: { type: 'video' | 'titles' | 'audio' }) {
  const d = {
    video: 'M3 5h12v14H3z M15 10l6-4v12l-6-4',
    titles: 'M5 8V5h14v3 M12 5v14 M9 19h6',
    audio: 'M3 10v4 M7.5 6v12 M12 3v18 M16.5 7v10 M21 10v4',
  }[type];
  return (
    <span className={styles.rail} title={type === 'titles' ? 'Titles and graphics' : type === 'audio' ? 'Audio' : 'Footage'}>
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"
        strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={d} /></svg>
    </span>
  );
}

export function TimelineTracks({ timeline, frame, selectedId, onSeek, onSelect, onTrim, onMove, posterUrl }: Props) {
  const viewport = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(640);
  const [zoom, setZoom] = useState(1);
  const [drag, setDrag] = useState<Gesture | null>(null);
  const { shots, titles, audio } = useMemo(() => arrange(timeline), [timeline]);
  const total = timelineFrames(timeline);
  const pixels = (Math.max(1, width - rail - 10) / total) * zoom;
  const tick = [1, 3, 6, 15, 30, 60, 90, 150, 300, 600, 900, 1800, 3600]
    .find(step => step * pixels >= 53) ?? total;
  const moving = drag?.kind === 'move' && Math.abs(drag.delta * pixels) >= 4 ? drag : null;
  const trimming = drag?.kind === 'trim' ? drag : null;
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

  function begin(e: PointerEvent, action: Action) {
    if (e.button !== 0 || !e.isPrimary || drag) return;
    const x = localX(e.clientX);
    e.currentTarget.setPointerCapture(e.pointerId);
    setDrag({ ...action, pointer: e.pointerId, x, delta: 0 });
    if (action.kind === 'seek') onSeek(clamp(Math.round(x / pixels), 0, total - 1));
    else {
      const { start, end, clip } = action.shot;
      onSeek(action.kind === 'move' ? clamp(Math.floor(x / pixels), start, end - 1)
        : action.edge === 'in' ? start : end - 1);
      onSelect(clip.id);
    }
  }

  // Keep the gesture local until release so one drag creates one undo step.
  function update(e: PointerEvent, commit = false) {
    if (!drag || e.pointerId !== drag.pointer) return;
    const el = viewport.current!;
    const bounds = el.getBoundingClientRect();
    if (!commit && zoom > 1) {
      if (e.clientX > bounds.right - 20) el.scrollLeft += 10;
      if (e.clientX < bounds.left + rail + 20) el.scrollLeft -= 10;
    }
    const x = localX(e.clientX);
    const delta = Math.round((x - drag.x) / pixels);
    if (commit) setDrag(null);
    if (drag.kind === 'seek') {
      onSeek(clamp(Math.round(x / pixels), 0, total - 1));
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

  function blocks(type: 'titles' | 'audio', rows: Block[][]) {
    return (
      <div className={styles.row} data-track={type}>
        <TrackIcon type={type} />
        <div className={styles.content}>
          {rows.map((items, i) => (
            <div className={styles.lane} key={i}>
              {items.map(b => (
                <button key={b.id} type="button" className={styles.block}
                  aria-pressed={selectedId === b.id}
                  style={{ left: b.start * pixels, width: Math.max(2, (b.end - b.start) * pixels - 2) }}
                  title={b.label + ' · ' + seconds(b.start) + ' – ' + seconds(b.end)}
                  onClick={e => {
                    onSeek(e.detail ? clamp(Math.floor(localX(e.clientX) / pixels), b.start, b.end - 1) : b.start);
                    onSelect(b.id);
                  }}>{b.label}</button>
              ))}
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
          {trimming ? 'Trim ' + trimming.edge + ' · ' +
            seconds(clipFrames(trimming.shot.clip) + (trimming.edge === 'in' ? -1 : 1) * trimming.delta)
            : moving ? 'Move to shot ' + (moving.target + 1)
              : shots.length + (shots.length === 1 ? ' shot' : ' shots') + ' · ' + seconds(total)}
        </span>
        <button type="button" disabled={zoom === 1} aria-label="Zoom out" onClick={() => setZoom(Math.max(1, zoom / 2))}>−</button>
        <button type="button" title="Fit timeline" onClick={() => setZoom(1)}>{zoom === 1 ? 'Fit' : zoom + '×'}</button>
        <button type="button" disabled={zoom >= 32} aria-label="Zoom in" onClick={() => setZoom(zoom * 2)}>+</button>
      </div>
      <div className={styles.viewport} ref={viewport}
        onPointerMove={e => update(e)} onPointerUp={e => update(e, true)}
        onPointerCancel={() => setDrag(null)} onLostPointerCapture={() => setDrag(null)}>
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
                return (
                  <div className={styles.shot} key={clip.id} data-selected={selected} data-drag={floating || !!cut}
                    style={{ left: (from + (floating ? moving.delta : 0)) * pixels, width: Math.max(2, widthPx - 2) }}>
                    <button type="button" className={styles.film} aria-pressed={selected}
                      aria-label={'Shot ' + (index + 1) + ', ' + label + ', ' + seconds(end - start)}
                      title={label + ' · Drag to reorder or use Option + arrow keys'}
                      style={{ backgroundImage: 'url(' + JSON.stringify(posterUrl(clip.assetId)) + ')' }}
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
          {blocks('audio', audio)}
          <div className={styles.cursor} style={{ left: rail + playX }} aria-hidden="true" />
        </div>
      </div>
    </section>
  );
}
