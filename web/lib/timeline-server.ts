import type { SupabaseClient } from '@supabase/supabase-js';
import { MAX_TIMELINE_FRAMES, parseTimeline, TIMELINE_FPS, type ReelTimeline } from '@fr94/reel-timeline';
import { parseTimedOverlayCues, resolveReelTextStyle } from '@fr94/reel-text-style';

import { TimelineError, timelineAssets, type TimelineAsset } from './timeline-assets';
import { reelResponse } from './weekly-reels-server';

type ReelRow = {
  id: string;
  title?: string | null;
  status: string;
  post_type: string;
  publishing_job_id: string | null;
  ready_to_publish_at: string | null;
  source_asset_ids: string[] | null;
  reel_instructions: Record<string, unknown> | null;
  updated_at: string;
};

export function timelineLock(row: Pick<ReelRow, 'publishing_job_id' | 'ready_to_publish_at' | 'status'>) {
  if (row.publishing_job_id || row.ready_to_publish_at ||
      ['ready_to_publish', 'posted', 'published', 'scheduled', 'publishing'].includes(row.status)) {
    return 'This Reel is in the publishing queue or already posted.';
  }
  if (!['needs_review', 'needs_rewrite'].includes(row.status)) {
    return 'Move this Reel back to review before editing.';
  }
  return null;
}

export async function loadTimelineReel(db: SupabaseClient, id: string): Promise<ReelRow> {
  const { data, error } = await db.from('post_candidates')
    .select('id,title,status,post_type,publishing_job_id,ready_to_publish_at,source_asset_ids,reel_instructions,updated_at')
    .eq('id', id).maybeSingle();
  if (error) throw error;
  if (!data) throw new TimelineError('Reel not found.', 404);
  if (data.post_type !== 'reel') throw new TimelineError('Only Reels have a timeline.');
  return data as ReelRow;
}

export function asTimeline(input: unknown) {
  try {
    return parseTimeline(input);
  } catch (e) {
    throw new TimelineError(e instanceof Error ? e.message : 'Invalid timeline.', 422);
  }
}

// Convert existing cuts in display order, never de-duplicate repeated shots.
export function fromOriginalSources(
  spec: Record<string, unknown>,
  sourceIds: string[],
  assets: Map<string, TimelineAsset>,
): ReelTimeline {
  const clipBased = spec.version === 'clips-v1' && Array.isArray(spec.clips) && spec.clips.length > 0;
  const pool = clipBased ? spec.clips as Record<string, unknown>[] :
    sourceIds.map(asset_id => ({ asset_id } as Record<string, unknown>));
  const style = resolveReelTextStyle(spec.text_style as Parameters<typeof resolveReelTextStyle>[0]);
  const cues = clipBased ? parseTimedOverlayCues(spec.timed_overlay_cues) : [];
  const title = clipBased && Array.isArray(spec.overlay_lines) ? spec.overlay_lines.join('\n').trim() : '';
  const end = Number(spec.overlay_end_sec ?? cues[0]?.start_sec ?? MAX_TIMELINE_FRAMES / TIMELINE_FPS);
  if (title && end > 0) cues.unshift({ start_sec: 0, end_sec: end, text: title });
  const clips: ReelTimeline['clips'] = [];
  let cursor = 0;
  for (const cut of pool) {
    const asset = assets.get(String(cut.asset_id));
    if (!asset || asset.kind === 'audio') {
      throw new TimelineError('A source is unavailable. Check this Reel’s assets.', 422);
    }
    const inFrame = Math.max(0, Math.round(Number(cut.start_sec ?? 0) * TIMELINE_FPS));
    const naturalOut = asset.kind === 'image' ? 3 * TIMELINE_FPS : asset.sourceFrames;
    const outFrame = Math.min(asset.sourceFrames, inFrame + MAX_TIMELINE_FRAMES - cursor,
      clipBased ? Math.round(Number(cut.end_sec) * TIMELINE_FPS) : naturalOut);
    if (outFrame <= inFrame || !Number.isInteger(outFrame - inFrame)) {
      throw new TimelineError('An original cut is outside the available footage or exceeds two minutes.', 422);
    }
    // GET and the first save both reconstruct the original. Stable item IDs
    // make restore/undo work even when several trims use the same video.
    const clipId = 'original-' + clips.length;
    const overlays: ReelTimeline['clips'][number]['overlays'] = [];
    for (const cue of cues) {
      const start = Math.max(0, Math.round(cue.start_sec * TIMELINE_FPS) - cursor);
      const stop = Math.min(outFrame - inFrame, Math.round(cue.end_sec * TIMELINE_FPS) - cursor);
      if (stop <= start) continue;
      overlays.push({
        id: clipId + '-cue-' + overlays.length, kind: 'text', text: cue.text, start, end: stop,
        size: style.fontsize,
        y: style.position === 'top' ? 154 + Math.round(style.fontsize / 2) :
          style.position === 'top_third' ? 320 : 960,
        color: /^#[\da-f]{6}$/i.test(style.font_color) ? style.font_color : '#ffffff',
      });
    }
    clips.push({
      id: clipId, assetId: asset.assetId, kind: asset.kind, name: asset.name,
      sourceFrames: asset.sourceFrames, inFrame, outFrame, volume: spec.keep_audio === false ? 0 : 1,
      overlays,
    });
    cursor += outFrame - inFrame;
  }
  return asTimeline({ version: 1, clips, audio: [] });
}

export async function timelineState(db: SupabaseClient, row: ReelRow) {
  const ri = row.reel_instructions ?? {};
  const timeline = ri.timeline != null ? asTimeline(ri.timeline) :
    fromOriginalSources(ri, row.source_asset_ids ?? [], await timelineAssets(db, row.source_asset_ids ?? []));
  const lockReason = timelineLock(row);
  return {
    timeline, timelineOriginal: ri.timelineOriginal == null ? timeline : asTimeline(ri.timelineOriginal),
    timelineRevision: typeof ri.timelineRevision === 'string' ? ri.timelineRevision : null,
    timelineEdited: ri.timelineEdited === true, locked: !!lockReason, lockReason,
  };
}

export function timelineFailure(err: unknown) {
  if (err instanceof TimelineError) return reelResponse({ error: err.message }, err.status);
  console.error('[timeline]', err instanceof Error ? err.message : 'Storage or data error');
  return reelResponse({ error: 'Could not load or update this Reel. Check the latest draft.' }, 500);
}
