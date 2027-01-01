import { getTimelineLayers, type ReelTimeline } from '@fr94/reel-timeline';
import type { PlaybackAssets } from '@/lib/timeline-playback';

function videoIds(timeline: ReelTimeline) {
  const ids = new Set(timeline.clips.filter(c => c.kind === 'video').map(c => c.assetId));
  for (const layer of getTimelineLayers(timeline)) if (layer.video && layer.assetId) ids.add(layer.assetId);
  return ids;
}

// Saved cuts have their own refresh, including the continuous sequence.
// A stable key prevents scrubbing, trims and layer edits from restarting polls.
export function unsavedPreviewKey(current: ReelTimeline, saved: ReelTimeline, assets?: PlaybackAssets) {
  if (current === saved) return '';
  const known = videoIds(saved);
  return [...videoIds(current)].filter(id => !known.has(id) && !assets?.media[id]).sort().join(',');
}

// Keep temporary playback URLs out of the undo stack and editable data.
export function mergePreviews(current: PlaybackAssets | undefined, incoming: PlaybackAssets): PlaybackAssets {
  return {
    ...current,
    media: { ...current?.media, ...incoming.media },
    posters: { ...current?.posters, ...incoming.posters },
  };
}
