import {
  MAX_TIMELINE_CLIPS, MAX_TIMELINE_FRAMES, parseTimeline, TIMELINE_FPS,
  type ReelTimeline, type TimelineSource,
} from '@fr94/reel-timeline';

// The picker and the server use the same cuts. Allocate shorter shots first
// so every selected asset fits, even when the first video exceeds two minutes.
export function newReelTimeline(sources: TimelineSource[]): ReelTimeline {
  if (!sources.length || sources.length > MAX_TIMELINE_CLIPS) {
    throw new Error('Choose between 1 and ' + MAX_TIMELINE_CLIPS + ' videos or photos.');
  }
  const clips = sources.map(({ assetId, name, kind, sourceFrames }, i) => {
    if (kind === 'audio') throw new Error('Start with a video or photo. Add audio in the editor.');
    return {
      id: 'shot-' + (i + 1), assetId, name, kind, sourceFrames, inFrame: 0,
      outFrame: kind === 'image' ? Math.min(sourceFrames, 3 * TIMELINE_FPS) : sourceFrames,
      volume: kind === 'image' ? 0 : 1, overlays: [],
    };
  });
  let remaining = MAX_TIMELINE_FRAMES;
  const shortestFirst = [...clips].sort((a, b) => a.outFrame - b.outFrame);
  shortestFirst.forEach((clip, i) => {
    clip.outFrame = Math.min(clip.outFrame, Math.floor(remaining / (clips.length - i)));
    remaining -= clip.outFrame;
  });
  return parseTimeline({ version: 1, clips, audio: [] });
}
