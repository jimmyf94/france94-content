import type { SupabaseClient } from '@supabase/supabase-js';
import { listCustomFonts } from '@fr94/reel-font-storage';
import { getTimelineLayers, MAX_TIMELINE_FRAMES, TIMELINE_FPS, timelineAssetIds, type ReelTimeline } from '@fr94/reel-timeline';

export type TimelineAsset = {
  assetId: string;
  name: string;
  kind: 'video' | 'image' | 'audio';
  mimeType: string;
  sourceFrames: number;
  description: string;
};

export const TIMELINE_ASSET_COLUMNS = [
  'id', 'status', 'drive_file_id', 'original_filename', 'current_filename', 'final_filename',
  'mime_type', 'duration_seconds', 'visual_summary', 'semantic_summary', 'usage_status',
  'candidate_eligibility', 'hard_locked',
].join(',');

export class TimelineError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

export function asTimelineAsset(row: Record<string, unknown>): TimelineAsset | null {
  const mimeType = String(row.mime_type ?? '').trim().toLowerCase().split(';')[0]!;
  const kind = mimeType.split('/')[0];
  if (!row.id || !row.drive_file_id || row.status !== 'processed' || row.hard_locked ||
      ['hard_locked', 'archived'].includes(String(row.usage_status)) ||
      ['excluded', 'needs_review', 'stale'].includes(String(row.candidate_eligibility)) ||
      (kind !== 'video' && kind !== 'audio' && kind !== 'image')) return null;
  if (kind === 'image' && !['image/png', 'image/jpeg', 'image/webp', 'image/avif'].includes(mimeType)) return null;
  const sourceFrames = kind === 'image' ? MAX_TIMELINE_FRAMES : Math.round(Number(row.duration_seconds) * TIMELINE_FPS);
  if (!Number.isSafeInteger(sourceFrames) || sourceFrames < 1 || sourceFrames > 4 * 3600 * TIMELINE_FPS) return null;
  return {
    assetId: String(row.id),
    name: String(row.final_filename || row.current_filename || row.original_filename || kind).slice(0, 120),
    kind, sourceFrames, mimeType,
    description: String(row.visual_summary || row.semantic_summary || '').slice(0, 180),
  };
}

// A timeline can have hundreds of graphic layers. Bound each PostgREST URL.
export async function timelineAssets(db: SupabaseClient, ids: string[]) {
  const uniqueIds = [...new Set(ids)];
  const map = new Map<string, TimelineAsset>();
  for (let i = 0; i < uniqueIds.length; i += 60) {
    const { data, error } = await db.from('content_assets').select(TIMELINE_ASSET_COLUMNS)
      .in('id', uniqueIds.slice(i, i + 60));
    if (error) throw error;
    for (const row of data ?? []) {
      const asset = asTimelineAsset(row as unknown as Record<string, unknown>);
      if (asset) map.set(asset.assetId, asset);
    }
  }
  return map;
}

export function validateTimelineAssets(timeline: ReelTimeline, assets: Map<string, TimelineAsset>) {
  const check = (id: string, kind: TimelineAsset['kind'], frames?: number, end?: number) => {
    const asset = assets.get(id);
    if (!asset || asset.kind !== kind) {
      throw new TimelineError('A source is unavailable or has the wrong type. Replace it before saving.', 422);
    }
    if ((frames != null && frames !== asset.sourceFrames) || (end != null && end > asset.sourceFrames)) {
      throw new TimelineError('Source length changed for ' + asset.name + '. Replace the source or adjust the trim.', 422);
    }
  };
  for (const clip of timeline.clips) {
    check(clip.assetId, clip.kind, clip.sourceFrames, clip.outFrame);
  }
  for (const overlay of getTimelineLayers(timeline)) {
    if (overlay.kind === 'graphic') check(overlay.assetId!, 'image');
  }
  for (const audio of timeline.audio) {
    check(audio.assetId, 'audio', audio.sourceFrames, audio.inFrame + audio.end - audio.start);
  }
}

export async function checkTimelineSources(db: SupabaseClient, timeline: ReelTimeline) {
  validateTimelineAssets(timeline, await timelineAssets(db, timelineAssetIds(timeline)));
  const fonts = new Set<string>();
  for (const cue of getTimelineLayers(timeline)) {
    if (cue.kind === 'text' && cue.font?.startsWith('custom-')) fonts.add(cue.font);
  }
  if (!fonts.size) return;
  const library = await listCustomFonts(db).catch(() => {
    throw new TimelineError('Could not verify uploaded fonts. Try again.', 503);
  });
  for (const font of library) fonts.delete(font.id);
  if (fonts.size) {
    throw new TimelineError('An uploaded font is missing. Choose another font or upload it again.', 422);
  }
}
