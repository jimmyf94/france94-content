import { z } from 'zod';

// Inclusive in, exclusive out. Timing is always integer frames, including PNG cues.
export const TIMELINE_FPS = 30;
export const MAX_TIMELINE_FRAMES = 120 * TIMELINE_FPS;
const frame = z.number().int().min(0).max(4 * 60 * 60 * TIMELINE_FPS);
const id = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/);
const assetId = z.string().uuid();
const name = z.string().max(512);
const volume = z.number().min(0).max(1);
const overlay = z.object({
  id, kind: z.enum(['graphic', 'text']), assetId: assetId.optional(),
  enterFrames: z.number().int().min(0).max(5).optional(),
  text: z.string().max(400), start: frame, end: frame,
  color: z.string().regex(/^#[a-fA-F0-9]{6}$/), size: z.number().int().min(24).max(180),
  y: z.number().int().min(0).max(1920),
}).strict();
const clip = z.object({
  id, assetId, name, kind: z.enum(['video','image']),
  inFrame: frame, outFrame: frame, sourceFrames: frame, volume,
  overlays: z.array(overlay).max(12),
}).strict();
const audio = z.object({
  id, assetId, name, start: frame, end: frame, inFrame: frame, sourceFrames: frame, volume,
}).strict();
const spec = z.object({
  version: z.literal(1), clips: z.array(clip).min(1).max(40), audio: z.array(audio).max(12),
}).strict();
export type TimelineClip = z.infer<typeof clip>;
export type TimelineOverlay = z.infer<typeof overlay>;
export type TimelineAudio = z.infer<typeof audio>;
export type ReelTimeline = z.infer<typeof spec>;
export const clipFrames = (c: TimelineClip) => c.outFrame - c.inFrame;
export const timelineFrames = (t: ReelTimeline) => t.clips.reduce((n, c) => n + clipFrames(c), 0);
export const timelineAssetIds = (t: ReelTimeline) => [...new Set([
  ...t.clips.flatMap(c => [c.assetId, ...c.overlays.flatMap(o => o.assetId ? [o.assetId] : [])]),
  ...t.audio.map(a => a.assetId),
])];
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
  for (const c of t.clips) {
    checkId(c.id);
    if (clipFrames(c) <= 0 || c.outFrame > c.sourceFrames) throw new Error('Invalid shot duration.');
    for (const o of c.overlays) {
      checkId(o.id);
      if (o.start >= o.end || o.end > clipFrames(c)) throw new Error('Title outside its shot.');
      if ((o.kind === 'graphic') !== !!o.assetId) throw new Error('Invalid graphic source.');
      if (o.kind === 'text' && (!o.text.trim() || o.text.includes('\0') || o.text.split('\n').length > 8)) {
        throw new Error('Enter between 1 and 8 lines of text.');
      }
    }
  }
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
    const start = o.start === 0 ? 0 : Math.max(o.start - from, 0);
    const end = (o.end === duration ? to : Math.min(to, o.end)) - from;
    if (end <= start) return [];
    const motion = o.enterFrames === undefined ? {} : {
      enterFrames: Math.max(0, o.enterFrames - Math.max(0, from - o.start)),
    };
    return [{ ...o, ...motion, id: newId ? newId() : o.id, start, end }];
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
  return { ...t, clips, audio: t.audio.filter(a => a.start < n).map(a => ({ ...a, end: Math.min(n, a.end) })) };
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

export type TimelineSource = Pick<TimelineClip,'assetId'|'name'|'sourceFrames'> & { kind: 'video'|'image'|'audio' };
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
