import { z } from 'zod';
import { isFont } from './reel-font-catalog.js';

// Inclusive in, exclusive out. Timing is always integer frames, including PNG cues.
export const TIMELINE_FPS = 30;
export const MAX_PREVIEW_SOURCE_SECONDS = 15 * 60;
export const MAX_TIMELINE_FRAMES = 120 * TIMELINE_FPS;
export const MAX_TIMELINE_CLIPS = 40;
export const MAX_VIDEO_LAYERS = 4;
const frame = z.number().int().min(0).max(4 * 60 * 60 * TIMELINE_FPS);
const id = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/);
const assetId = z.string().uuid();
const name = z.string().max(512);
const volume = z.number().min(0).max(1);
const color = z.string().regex(/^#[a-fA-F0-9]{6}$/);
// Coordinates are centres in the full 1080 × 1920 composition, independent
// of the preview size. A shot covers by default. Overlays fit in the frame.
const transform = z.object({
  x: z.number().int().min(0).max(1080), y: z.number().int().min(0).max(1920),
  scale: z.number().min(0.1).max(3),
}).strict();
const video = transform.extend({ inFrame: frame, sourceFrames: frame, volume, opacity: volume });
const gradient = z.object({
  from: color, to: color, fromOpacity: z.number().min(0).max(1), toOpacity: z.number().min(0).max(1),
  direction: z.enum(['up','down','left','right']), extent: z.number().int().min(1).max(100),
}).strict();
const overlay = z.object({
  id, kind: z.enum(['graphic', 'text', 'gradient', 'video']), assetId: assetId.optional(),
  video: video.optional(),
  gradient: gradient.optional(), boxWidth: z.number().int().min(200).max(1000).optional(), wrap: z.boolean().optional(),
  imageBox: z.object({
    width:z.number().int().min(50).max(1080), x:z.number().int().min(0).max(1080),
    y:z.number().int().min(0).max(1920), opacity:z.number().min(0).max(1),
  }).strict().optional(),
  enterFrames: z.number().int().min(0).max(5).optional(),
  text: z.string().max(400), start: frame, end: frame,
  color, size: z.number().int().min(24).max(180),
  font: z.string().refine(isFont, 'Choose a font from Studio.').optional(),
  weight: z.number().int().min(100).max(900).multipleOf(100).optional(),
  italic: z.boolean().optional(), letterSpacing: z.number().min(-10).max(32).optional(),
  lineHeight: z.number().min(0.7).max(2).optional(),
  background: color.optional(), backgroundOpacity: z.number().min(0).max(1).optional(),
  outline: color.optional(), outlineWidth: z.number().int().min(0).max(16).optional(),
  y: z.number().int().min(0).max(1920),
}).strict();
const clip = z.object({
  id, assetId, name, kind: z.enum(['video','image']),
  inFrame: frame, outFrame: frame, sourceFrames: frame, volume,
  transform: transform.extend({ fit: z.enum(['cover','contain']).optional(), opacity: volume.optional() }).optional(),
  overlays: z.array(overlay).max(48),
}).strict();
const audio = z.object({
  id, assetId, name, start: frame, end: frame, inFrame: frame, sourceFrames: frame, volume,
}).strict();
const spec = z.object({
  version: z.literal(1), clips: z.array(clip).min(1).max(MAX_TIMELINE_CLIPS), audio: z.array(audio).max(48),
  // A layer spanning a cut has a single identity and times on the Reel clock.
  // Existing graphics attached to shots keep their relative timing.
  layers: z.array(overlay).max(160).optional(),
}).strict();
export type TimelineClip = z.infer<typeof clip>;
export type TimelineOverlay = z.infer<typeof overlay>;
export const timelineOverlaySchema = overlay;
export type TimelineAudio = z.infer<typeof audio>;
export type ReelTimeline = z.infer<typeof spec>;
export const clipFrames = (c: TimelineClip) => c.outFrame - c.inFrame;
// This preview contains just the ordered source windows, centre-cropped to
// cover 9:16. Studio composites transforms, opacity, titles and audio live.
export function baseSequenceKey(t:ReelTimeline):string|null {
  if(t.clips.length<3 || (t.clips.length<8 && !t.clips.some(c=>clipFrames(c)<TIMELINE_FPS*2)))return null;
  if(t.clips.some(c=>c.kind!=='video'||c.volume!==0||c.transform?.fit==='contain'))return null;
  return JSON.stringify(t.clips.map(c=>[c.assetId,c.inFrame,c.outFrame]));
}
export const timelineFrames = (t: ReelTimeline) => t.clips.reduce((n, c) => n + clipFrames(c), 0);
export const timelineAssetIds = (t: ReelTimeline) => [...new Set([
  ...t.clips.flatMap(c => [c.assetId, ...c.overlays.flatMap(o => o.assetId ? [o.assetId] : [])]),
  ...(t.layers ?? []).flatMap(o => o.assetId ? [o.assetId] : []),
  ...t.audio.map(a => a.assetId),
])];
export function validateOverlay(o: TimelineOverlay, limit: number) {
  if (o.start >= o.end || o.end > limit) throw new Error('Title or layer outside its shot or the Reel.');
  if (o.kind === 'video' && !o.assetId) throw new Error('Missing video layer source.');
  if (o.kind !== 'video' && (o.kind === 'graphic') !== !!o.assetId) throw new Error('Invalid graphic source.');
  if ((o.kind === 'video') !== !!o.video) throw new Error('Invalid video layer settings.');
  if (o.video && o.video.inFrame + o.end - o.start > o.video.sourceFrames) {
    throw new Error('Video layer extends beyond its source.');
  }
  if ((o.kind === 'gradient') !== !!o.gradient) throw new Error('Invalid gradient settings.');
  if (o.imageBox && o.kind !== 'graphic') throw new Error('Only graphics can have an image box.');
  if (o.kind === 'text' && (!o.text.trim() || o.text.includes('\0') || o.text.split('\n').length > 8)) {
    throw new Error('Enter between 1 and 8 lines of text.');
  }
}
// The decoder budget applies only to simultaneously playing video overlays.
// Count ends before starts so splitting a layer never consumes an extra slot.
export function validateVideoOverlap(layers: TimelineOverlay[]) {
  const videos = layers.filter(o => o.kind === 'video');
  if (videos.length <= MAX_VIDEO_LAYERS) return;
  const events = videos.flatMap(o => [{ at:o.start, delta:1 }, { at:o.end, delta:-1 }]);
  events.sort((a,b) => a.at - b.at || a.delta - b.delta);
  let active = 0;
  for (const event of events) {
    active += event.delta;
    if (active > MAX_VIDEO_LAYERS) throw new Error('Up to ' + MAX_VIDEO_LAYERS + ' video layers can overlap. Move or trim a layer.');
  }
}

export function parseTimeline(input: unknown): ReelTimeline {
  const result = spec.safeParse(input);
  if (!result.success) {
    const first = result.error.issues[0]!;
    throw new Error('Invalid timeline ' + first.path.join('.') + ' — ' + first.message);
  }
  const t = result.data;
  const ids = new Set<string>();
  const checkId = (v: string) => {
    if (ids.has(v)) throw new Error('Duplicate timeline item.');
    ids.add(v);
  };
  const n = timelineFrames(t);
  if (n > MAX_TIMELINE_FRAMES) throw new Error('Keep your Reel under 2 minutes.');
  const checkOverlay = (o: TimelineOverlay, limit: number) => {
    checkId(o.id);
    validateOverlay(o, limit);
  };
  for (const o of t.layers ?? []) checkOverlay(o, n);
  let start = 0;
  for (const c of t.clips) {
    checkId(c.id);
    if (clipFrames(c) <= 0 || c.outFrame > c.sourceFrames) throw new Error('Invalid shot duration.');
    for (const o of c.overlays) checkOverlay(o, clipFrames(c));
    const end = start + clipFrames(c);
    const crossing = t.layers?.filter(o => o.start < end && o.end > start).length ?? 0;
    if (crossing + c.overlays.length > 48) throw new Error('Keep each shot to 48 layers or fewer.');
    start = end;
  }
  validateVideoOverlap(getTimelineLayers(t));
  for (const a of t.audio) {
    checkId(a.id);
    if (a.start >= a.end || a.end > n || a.inFrame + a.end - a.start > a.sourceFrames) {
      throw new Error('Audio outside the source or edit.');
    }
  }
  return t;
}

export function clipAt(t: ReelTimeline, frame: number) {
  let start = 0;
  for (const [index, item] of t.clips.entries()) {
    if (frame < start + clipFrames(item) || index === t.clips.length - 1) {
      return { item, index, start, local: Math.max(0, Math.min(clipFrames(item) - 1, frame - start)) };
    }
    start += clipFrames(item);
  }
  throw new Error('Missing video.');
}

const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, n));

// A trimmed cue follows its source frames. When extending a shot, keep full-bleed
// graphics pinned to its edges. A split produces two independent cue instances.
function sliceClip(c: TimelineClip, from: number, to: number, newId?: () => string): TimelineClip {
  const duration = clipFrames(c);
  const overlays = c.overlays.flatMap(o => {
    // When extending a shot, an attached video can follow the edge only as
    // far as its own media allows. Never freeze or repeat a missing frame.
    const first = o.start === 0 ? (o.video ? -o.video.inFrame : from) : o.start;
    const last = o.end === duration ? (o.video ? o.start + o.video.sourceFrames - o.video.inFrame : to) : o.end;
    const start = Math.max(from, first) - from;
    const end = Math.min(to, last) - from;
    if (end <= start) return [];
    return [{ ...advanceOverlay(o, from + start - o.start), id: newId ? newId() : o.id, start, end }];
  });
  return { ...c, id: newId ? newId() : c.id, inFrame: c.inFrame + from, outFrame: c.inFrame + to, overlays };
}

export function splitTimeline(t: ReelTimeline, frame: number, newId = (): string => crypto.randomUUID()): ReelTimeline {
  if (frame <= 0 || frame >= timelineFrames(t)) return t;
  const {item, index, local} = clipAt(t, frame);
  if (!local) return t;
  return { ...t, clips: [...t.clips.slice(0,index), sliceClip(item,0,local),
    sliceClip(item,local,clipFrames(item),newId), ...t.clips.slice(index+1)] };
}

// Audio is an independent track on the sequence clock. Picture edits only
// truncate audio that extends past the new end. Undo restores those samples.
export function setClips(t: ReelTimeline, clips: TimelineClip[]): ReelTimeline {
  if (!clips.length) return t;
  const n = timelineFrames({ ...t, clips });
  const fit = <T extends {start:number;end:number}>(items:T[]) =>
    items.filter(a => a.start < n).map(a => a.end > n ? { ...a, end:n } : a);
  return { ...t, clips, audio: fit(t.audio), ...(t.layers ? {layers:fit(t.layers)} : {}) };
}

export function trimTimeline(t: ReelTimeline, id: string, edge: 'in'|'out', delta: number): ReelTimeline {
  const room = MAX_TIMELINE_FRAMES - timelineFrames(t);
  return setClips(t,t.clips.map(c => {
    if (c.id !== id) return c;
    const d = clipFrames(c);
    return edge === 'in'
      ? sliceClip(c,clamp(delta, -Math.min(room, c.inFrame), d - 1), d)
      : sliceClip(c,0,clamp(d + delta, 1, Math.min(c.sourceFrames - c.inFrame,d + room)));
  }));
}

export type TimelineSource = Pick<TimelineClip,'assetId'|'name'|'sourceFrames'> & {
  kind: 'video'|'image'|'audio'; mimeType?: string;
};
export function replaceShot(t: ReelTimeline, id: string, source: TimelineSource): ReelTimeline {
  if (source.kind === 'audio') throw new Error('Choose a video or image.');
  const kind = source.kind;
  return setClips(t,t.clips.map(c => {
    if (c.id !== id) return c;
    const len = Math.min(clipFrames(c),source.sourceFrames);
    return { ...sliceClip(c,0,len), kind, assetId:source.assetId, name:source.name,
      sourceFrames:source.sourceFrames, inFrame:0, outFrame:len };
  }));
}

// Inspector, preview and tracks all use absolute frame numbers. Keep relative
// storage for an attached layer until an edit takes it outside its shot.
export function getTimelineLayers(t: ReelTimeline): TimelineOverlay[] {
  let start = 0;
  const layers: TimelineOverlay[] = [];
  for (const clip of t.clips) {
    for (const o of clip.overlays) {
      layers.push({ ...o, start: start + o.start, end: start + o.end });
    }
    start += clipFrames(clip);
  }
  return t.layers?.length ? layers.concat(t.layers) : layers;
}

function advanceOverlay(o: TimelineOverlay, frames: number): TimelineOverlay {
  if (o.video) return { ...o, video: { ...o.video, inFrame:o.video.inFrame+frames } };
  return o.enterFrames === undefined || frames <= 0 ? o :
    { ...o, enterFrames: Math.max(0, o.enterFrames - frames) };
}

const stack = (o: TimelineOverlay) => o.kind === 'video' ? 0 : o.kind === 'gradient' ? 1 : 2;

// Render-only projection. A layer spanning several shots remains a single
// selection in storage. Never restart a video or entrance animation at a cut.
export function projectTimelineLayers(t: ReelTimeline): ReelTimeline {
  const {layers, ...rest} = t;
  if (!layers?.length && !t.clips.some(c=>c.overlays.some(o=>stack(o)<2))) return rest;
  let start = 0;
  const clips = t.clips.map(clip => {
    const end = start + clipFrames(clip);
    const extra = (layers ?? []).flatMap(o => {
      if (o.start >= end || o.end <= start) return [];
      return [{
        ...advanceOverlay(o, Math.max(0, start - o.start)),
        start: Math.max(0, o.start - start), end: Math.min(o.end, end) - start,
      }];
    });
    start = end;
    // Stable sort a new array so the draft's stacking order stays editable.
    const overlays = clip.overlays.concat(extra);
    return overlays.length ? { ...clip, overlays: overlays.sort((a,b)=>stack(a)-stack(b)) } : clip;
  });
  return { ...rest, clips };
}

function replaceOverlay(t: ReelTimeline, key: string, parts: TimelineOverlay[]): ReelTimeline {
  if (t.layers?.some(o => o.id === key)) {
    return { ...t, layers: t.layers.flatMap(o => o.id === key ? parts : [o]) };
  }
  const i = t.clips.findIndex(c => c.overlays.some(o => o.id === key));
  if (i < 0) return t;
  const clip = t.clips[i]!;
  const start = t.clips.slice(0,i).reduce((sum,c) => sum + clipFrames(c), 0);
  const local = parts.every(o => o.start >= start && o.end <= start + clipFrames(clip));
  const inside = local ? parts.map(o => ({...o, start:o.start-start, end:o.end-start})) : [];
  const overlays = clip.overlays.flatMap(o => o.id === key ? inside : [o]);
  const clips = t.clips.map(c => c === clip ? { ...c, overlays } : c);
  return local ? { ...t, clips } : { ...t, clips, layers: [...(t.layers ?? []), ...parts] };
}

export function updateTimelineLayer(t: ReelTimeline, cue: TimelineOverlay): ReelTimeline {
  return replaceOverlay(t, cue.id, [cue]);
}

export function removeTimelineLayer(t: ReelTimeline, key: string): ReelTimeline {
  if (t.audio.some(a => a.id === key)) return { ...t, audio:t.audio.filter(a => a.id !== key) };
  return replaceOverlay(t, key, []);
}

export type LayerAction = 'move' | 'in' | 'out';
export function layerDeltaLimits(t: ReelTimeline, key: string, action: LayerAction) {
  const item = t.audio.find(o => o.id === key) ?? getTimelineLayers(t).find(o => o.id === key);
  if (!item) return { min:0, max:0 };
  const source = 'inFrame' in item ? item : item.video;
  const { start, end } = item;
  const span = end - start;
  const tail = timelineFrames(t) - end;
  if (action === 'in') return { min:source ? -Math.min(source.inFrame,start) : -start, max:span-1 };
  if (action === 'out') return { min:1-span, max:source ? Math.min(tail,source.sourceFrames-source.inFrame-span) : tail };
  return { min:-start, max:tail };
}

export function editTimelineLayer(t: ReelTimeline, key: string, action: LayerAction, delta: number): ReelTimeline {
  const {min,max} = layerDeltaLimits(t,key,action);
  const d = clamp(Math.round(delta),min,max);
  if (!d) return t;
  const left = action === 'out' ? 0 : d;
  const right = action === 'in' ? 0 : d;
  const a = t.audio.find(o => o.id === key);
  if (a) {
    // Left trims slip the source by the same amount, so the sound that
    // remains still plays on its original frame. Moving never slips audio.
    const next = { ...a, start:a.start+left, end:a.end+right,
      inFrame:a.inFrame+(action==='in' ? d : 0) };
    return { ...t, audio:t.audio.map(o => o === a ? next : o) };
  }
  const o = getTimelineLayers(t).find(item => item.id === key);
  if (!o) return t;
  const cue = o.video && action==='in' ? advanceOverlay(o, d) : o;
  return updateTimelineLayer(t,{ ...cue, start:o.start+left, end:o.end+right });
}

export function canSplitSelection(t: ReelTimeline, key: string, frame: number) {
  const sound = t.audio.find(a => a.id === key);
  if (sound) return sound.start < frame && frame < sound.end && t.audio.length < 48;
  const title = getTimelineLayers(t).find(o => o.id === key);
  if (title) return title.start < frame && frame < title.end;
  const { item, start } = clipAt(t, frame);
  return item.id === key && frame > start && frame < start + clipFrames(item) && t.clips.length < MAX_TIMELINE_CLIPS;
}

// Never fall back to a video cut if the playhead is outside the selection.
export function splitSelection(t: ReelTimeline, key: string, frame: number, newId = (): string => crypto.randomUUID()) {
  if (!canSplitSelection(t,key,frame)) return { timeline:t, selected:key };
  const rightId = newId();
  const a = t.audio.find(audio => audio.id === key);
  if (a) {
    const left = { ...a, end:frame };
    const right = { ...a, id:rightId, start:frame, inFrame:a.inFrame+frame-a.start };
    const audio = t.audio.flatMap(item => item === a ? [left,right] : [item]);
    return { timeline:{ ...t, audio }, selected:rightId };
  }
  const o = getTimelineLayers(t).find(cue => cue.id === key);
  if (o) {
    const left = { ...o, end:frame };
    const right = { ...advanceOverlay(o,frame-o.start), id:rightId, start:frame };
    return { timeline:replaceOverlay(t,key,[left,right]), selected:rightId };
  }
  // Splitting footage alone must not split an unselected title. Keep all
  // layers of this shot together in stacking order on the sequence clock.
  const { item, start, index, local } = clipAt(t,frame);
  const detached = item.overlays.map(cue => ({ ...cue, start:start+cue.start, end:start+cue.end }));
  const bare = { ...item, overlays:[] };
  const clips = [...t.clips.slice(0,index), sliceClip(bare,0,local),
    sliceClip(bare,local,clipFrames(item),() => rightId), ...t.clips.slice(index+1)];
  const timeline = detached.length ? { ...t, clips, layers:[...detached,...(t.layers ?? [])] } : { ...t, clips };
  return { timeline, selected:rightId };
}
