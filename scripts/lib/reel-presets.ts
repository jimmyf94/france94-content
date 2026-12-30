import { z } from 'zod';
import {
  clipAt, clipFrames, getTimelineLayers, MAX_TIMELINE_FRAMES, parseTimeline, TIMELINE_FPS,
  timelineFrames, timelineOverlaySchema, updateTimelineLayer, validateOverlay, validateVideoOverlap,
  type ReelTimeline, type TimelineOverlay,
} from './reel-timeline.js';

const draft = z.object({
  name: z.string().trim().min(1).max(80).regex(/^[^\p{Cc}\p{Zl}\p{Zp}]+$/u),
  kind: z.enum(['style','component']),
  layers: z.array(timelineOverlaySchema).min(1).max(48),
}).strict();
export type PresetDraft = z.infer<typeof draft>;
export type ReelPreset = PresetDraft & { id: string; createdAt: string };

// Normalize on both sides of the API. A submitted style must never persist the
// original title, selection IDs or source timing, even if it bypassed the editor.
export function parsePresetDraft(input: unknown): PresetDraft {
  const parsed = draft.safeParse(input);
  if (!parsed.success) {
    const { path } = parsed.error.issues[0]!;
    if (path[0] === 'name') throw new Error('Enter a single-line name of 1–80 characters.');
    if (path[0] === 'layers' && path.length === 1) throw new Error('Choose between 1 and 48 layers.');
    throw new Error('Invalid preset. Check the layer settings.');
  }
  const { name, kind, layers } = parsed.data;
  if (kind === 'style' && (layers.length !== 1 || layers[0]!.kind !== 'text')) {
    throw new Error('Choose exactly one text layer to save a style.');
  }
  const ids = new Set<string>();
  for (const layer of layers) {
    validateOverlay(layer, MAX_TIMELINE_FRAMES);
    if (layer.text.includes('\0')) throw new Error('Invalid layer text.');
    if (ids.has(layer.id)) throw new Error('Choose each layer only once.');
    ids.add(layer.id);
  }
  validateVideoOverlap(layers);
  const first = Math.min(...layers.map(o => o.start));
  return { name, kind, layers: layers.map((o, i) => ({
    ...o, id: 'layer-' + (i + 1),
    ...(kind === 'style' ? { text: 'New title', start: 0, end: 3 * TIMELINE_FPS }
      : { start: o.start - first, end: o.end - first }),
  })) };
}

export function makePreset(t: ReelTimeline, ids: string[], kind: PresetDraft['kind'], name: string): PresetDraft {
  const selection = new Set(ids);
  // Keep the original stacking order, regardless of which layer was picked first.
  const layers = getTimelineLayers(t).filter(o => selection.has(o.id));
  if (selection.size !== ids.length || layers.length !== ids.length) {
    throw new Error('Select existing text, video, gradient or graphic layers once each.');
  }
  return parsePresetDraft({ name, kind, layers });
}

export function applyPreset(t: ReelTimeline, preset: PresetDraft, selected: string, frame: number,
  newId = (): string => crypto.randomUUID()) {
  // Saved presets also carry server metadata which isn't part of a draft.
  const { kind, layers } = parsePresetDraft({ name:preset?.name, kind:preset?.kind, layers:preset?.layers });
  const remaining = timelineFrames(t) - frame;
  if (!Number.isInteger(frame) || frame < 0 || remaining <= 0) {
    throw new Error('Move the playhead inside the Reel to apply a preset.');
  }
  let additions: TimelineOverlay[];
  if (kind === 'style') {
    const style = layers[0]!;
    const target = getTimelineLayers(t).find(o => o.id === selected);
    if (target?.kind === 'text') {
      // Start from the style so omitted paint options clear old overrides.
      const { id, text, start, end } = target;
      const next = updateTimelineLayer(t, { ...style, id, text, start, end });
      return { timeline:parseTimeline(next), selected, frame:Math.max(start, Math.min(end - 1, frame)) };
    }
    if (selected && !target && !t.clips.some(c => c.id === selected) && !t.audio.some(a => a.id === selected)) {
      throw new Error('The selected item changed. Select a layer or a shot and try again.');
    }
    const shot = clipAt(t, frame);
    additions = [{ ...style, id:newId(), start:frame, end:shot.start + clipFrames(shot.item) }];
  } else {
    const duration = Math.max(...layers.map(o => o.end));
    const scale = Math.min(1, remaining / duration);
    // Round shared boundaries together. Very short cues may overlap on the
    // last frame, but even a one-frame destination keeps every layer editable.
    additions = layers.map(o => {
      const start = Math.min(remaining - 1, Math.round(o.start * scale));
      const end = Math.max(start + 1, Math.round(o.end * scale));
      return { ...o, id:newId(), start:frame + start, end:frame + end };
    });
  }
  const originals = t.layers ?? [];
  if (originals.length + additions.length > 160) throw new Error('Keep the Reel to 160 independent layers or fewer.');
  const timeline = parseTimeline({ ...t, layers:[...originals, ...additions] });
  const visible = additions.filter(o => o.start === frame);
  const focus = visible.find(o => o.kind === 'text') ?? visible[0]!;
  return { timeline, selected:focus.id, frame };
}
