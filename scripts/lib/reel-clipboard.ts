import {
  clipAt, clipFrames, getTimelineLayers, MAX_TIMELINE_CLIPS, MAX_TIMELINE_FRAMES, parseTimeline, splitTimeline, timelineFrames,
  type ReelTimeline, type TimelineAudio, type TimelineClip, type TimelineOverlay,
} from './reel-timeline.js';

export type TimelineCopy =
  | { kind: 'shot'; item: TimelineClip }
  | { kind: 'audio'; item: TimelineAudio }
  | { kind: 'layer'; item: TimelineOverlay };

// Keep a snapshot, including nested gradient settings and attached shot layers.
// The original may be edited, split or deleted before a paste.
export function copySelection(t: ReelTimeline, key: string): TimelineCopy | null {
  const clip = t.clips.find(c => c.id === key);
  if (clip) return { kind: 'shot', item: structuredClone(clip) };
  const track = t.audio.find(a => a.id === key);
  if (track) return { kind: 'audio', item: structuredClone(track) };
  const layer = getTimelineLayers(t).find(o => o.id === key);
  return layer ? { kind: 'layer', item: structuredClone(layer) } : null;
}

export function pasteSelection(t: ReelTimeline, copy: TimelineCopy, frame: number,
  newId = (): string => crypto.randomUUID()) {
  const length = timelineFrames(t);
  if (!Number.isInteger(frame) || frame < 0 || frame > length || (frame === length && copy.kind !== 'shot')) {
    throw new Error('Move the playhead inside the Reel to paste.');
  }
  const selected = newId();
  let next: ReelTimeline;
  let truncated = false;
  if (copy.kind === 'shot') {
    if (length + clipFrames(copy.item) > MAX_TIMELINE_FRAMES) {
      throw new Error('Trim the footage before pasting to keep the Reel within 2 minutes.');
    }
    // At a cut, insert before the following shot. Inside one, keep the two
    // parts with their own source frames and attached artwork. Independent
    // audio and layers retain their original times on the Reel clock.
    const split = splitTimeline(t, frame, newId);
    if (split.clips.length >= MAX_TIMELINE_CLIPS) {
      throw new Error('Pasting here would exceed the ' + MAX_TIMELINE_CLIPS + '-shot limit.');
    }
    const index = frame === length ? split.clips.length : clipAt(split, frame).index;
    const shot = structuredClone(copy.item);
    shot.id = selected;
    for (const layer of shot.overlays) layer.id = newId();
    const clips = split.clips.slice();
    clips.splice(index, 0, shot);
    next = { ...t, clips };
  } else {
    const duration = copy.item.end - copy.item.start;
    const end = Math.min(length, frame + duration);
    truncated = end - frame < duration;
    const range = { id: selected, start: frame, end };
    if (copy.kind === 'audio') {
      if (t.audio.length >= 48) throw new Error('Remove an audio segment before pasting. The limit is 48.');
      next = { ...t, audio: [...t.audio, { ...copy.item, ...range }] };
    } else {
      const layers = t.layers ?? [];
      if (layers.length >= 160) throw new Error('Remove a layer before pasting. The limit is 160.');
      next = { ...t, layers: [...layers, { ...structuredClone(copy.item), ...range }] };
    }
  }
  // Validate the combined edit, including layers intersecting the new shot.
  return { timeline: parseTimeline(next), selected, frame, truncated };
}
