import { parseTimeline, type ReelTimeline } from '@fr94/reel-timeline';

type Checkpoint = { revision: string | null; timeline: ReelTimeline };
export type Recovery = { timeline: ReelTimeline; frame: number };

// Tab-local and per user. Do not copy the job, signatures, media or undo stack.
export function readRecovery(raw:string|null, saved:Checkpoint):Recovery|null {
  if (!raw) return null;
  try {
    const data = JSON.parse(raw);
    if (!data || data.revision !== saved.revision || !Number.isFinite(data.at)
        || data.at < Date.now() - 24 * 3600_000 || !Number.isSafeInteger(data.frame)) return null;
    // Imported legacy cuts don't have a revision until first save.
    const base=JSON.stringify(saved.timeline);
    if (!saved.revision && data.base !== base) return null;
    if (JSON.stringify(data.timeline) === base) return null;
    return {timeline:parseTimeline(data.timeline),frame:data.frame};
  } catch { return null; }
}

export function recoveryData(saved:Checkpoint, edit:Recovery) {
  return JSON.stringify({ revision:saved.revision, base:saved.revision?undefined:JSON.stringify(saved.timeline),
    at:Date.now(), timeline:edit.timeline, frame:edit.frame });
}
