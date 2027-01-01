import { randomUUID } from 'node:crypto';
import type { NextRequest } from 'next/server';
import { z } from 'zod';

import { studioRequest } from '@/lib/music/server';
import { POST_CANDIDATE_DETAIL_COLUMNS } from '@/lib/post-candidate-api-columns';
import { getSupabaseServiceRole } from '@/lib/supabase-server';
import { checkTimelineSources, TimelineError } from '@/lib/timeline-assets';
import { asTimeline, loadTimelineReel, timelineFailure, timelineState } from '@/lib/timeline-server';
import { initialJob, playbackAssets, queuePreviewBuild, withDeadline } from '@/lib/timeline-playback';
import { reelResponse, reviewAccess, reviewActor, type ReelContext } from '@/lib/weekly-reels-server';

export const runtime = 'nodejs';

export async function GET(req: NextRequest, { params }: ReelContext) {
  const { id } = await params;
  const actor = await reviewActor(req, id);
  if (actor instanceof Response) return actor;
  try {
    const db = getSupabaseServiceRole();
    const row=await loadTimelineReel(db,id);
    const state=await timelineState(db,row);
    if(req.nextUrl.searchParams.get('previews')==='1'){
      const empty={media:{},posters:{}};
      return reelResponse(state.locked?empty:await withDeadline(playbackAssets(db,state.timeline),empty));
    }
    if(state.locked)return reelResponse(state);
    const [job,assets]=await Promise.all([
      withDeadline(initialJob(db,id,row.reel_instructions),undefined),
      withDeadline(playbackAssets(db,state.timeline),{media:{},posters:{}}),
    ]);
    return reelResponse({...state,title:row.title,viewer:actor.id,job,assets});
  } catch (e) { return timelineFailure(e); }
}

const patch = z.object({
  timeline: z.unknown(),
  timelineRevision: z.string().uuid().nullable(),
}).strict();

export async function PATCH(req: NextRequest, { params }: ReelContext) {
  const { id } = await params;
  const denied = await reviewAccess(req, id);
  if (denied) return denied;
  if (!studioRequest(req)) return reelResponse({ error: 'Edit this Reel in Studio.' }, 403);
  const input = patch.safeParse(await req.json().catch(() => null));
  if (!input.success) return reelResponse({ error: 'Invalid timeline update.' }, 400);
  try {
    const db = getSupabaseServiceRole();
    const row = await loadTimelineReel(db, id);
    const state = await timelineState(db, row);
    if (state.lockReason) throw new TimelineError(state.lockReason, 409);
    const conflict = 'The Reel changed in another session. Reload the latest draft.';
    if (input.data.timelineRevision !== state.timelineRevision) throw new TimelineError(conflict, 409);
    const timeline = asTimeline(input.data.timeline);
    const sources = await checkTimelineSources(db, timeline);
    const timelineRevision = randomUUID();
    const reel_instructions = {
      ...row.reel_instructions,
      timeline,
      timelineOriginal: state.timelineOriginal,
      timelineRevision,
      timelineEdited: true,
    };
    const now = new Date().toISOString();
    // Compare-and-swap also guards the first conversion of a legacy clip reel
    // and concurrent approval. Only manual Studio drafts track the current cut
    // in the source arrays. Generated candidates keep their original sources.
    let update = db.from('post_candidates')
      .update({ reel_instructions, updated_at: now, cover_thumbnail_url: null,
        ...(row.reel_instructions?.origin === 'studio-editor' ? sources : {}) })
      .eq('id', id).eq('updated_at', row.updated_at).eq('status', row.status)
      .is('publishing_job_id', null).is('ready_to_publish_at', null);
    const currentRevision = 'reel_instructions->>timelineRevision';
    update = state.timelineRevision ? update.eq(currentRevision, state.timelineRevision) : update.is(currentRevision, null);
    const { data: candidate, error } = await update.select(POST_CANDIDATE_DETAIL_COLUMNS).maybeSingle();
    if (error) throw error;
    if (!candidate) throw new TimelineError(conflict, 409);

    // Invalidate only the previous render, never a concurrent job started for
    // the new revision. Worker and publishing also verify the revision on use.
    let invalidate = db.from('production_jobs').update({
      status: 'needs_manual_production', output_video_url: null, output_drive_file_id: null,
      thumbnail_url: null, render_log: null, render_strategy: null,
      error_message: null, updated_at: now,
    }).eq('post_candidate_id', id).eq('production_type', 'reel');
    const revision = 'reel_specification->>timelineRevision';
    invalidate = state.timelineRevision
      ? invalidate.or(revision + '.is.null,' + revision + '.eq.' + state.timelineRevision)
      : invalidate.is(revision, null);
    const { error: jobError } = await invalidate;
    if (jobError) console.warn('[timeline] stale job invalidation', jobError.message);
    queuePreviewBuild(timeline,state.timeline);
    return reelResponse({ ...state, timeline, timelineRevision, timelineEdited: true, candidate });
  } catch (e) { return timelineFailure(e); }
}
