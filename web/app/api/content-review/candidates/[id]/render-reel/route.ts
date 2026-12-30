import { NextRequest, NextResponse } from 'next/server';

import { normalizeReelSpecOverlay } from '@fr94/reel-text-style';

import { dispatchGithubWorkflow } from '@/lib/github-dispatch';
import { assertReviewAuthorized } from '@/lib/review-auth';
import { getSupabaseServiceRole } from '@/lib/supabase-server';
import { checkTimelineSources } from '@/lib/timeline-assets';
import { asTimeline, timelineFailure } from '@/lib/timeline-server';

export const runtime = 'nodejs';

function isRenderableReel(candidate: {
  post_type?: string | null;
  reel_instructions: unknown;
  source_asset_ids: unknown;
}): boolean {
  if (candidate.post_type?.trim() !== 'reel') return false;

  const ri =
    candidate.reel_instructions != null && typeof candidate.reel_instructions === 'object'
      ? (candidate.reel_instructions as Record<string, unknown>)
      : null;

  if (ri?.timeline || (ri?.version === 'clips-v1' && Array.isArray(ri.clips) && ri.clips.length > 0)) {
    return true;
  }

  const sa = Array.isArray(candidate.source_asset_ids)
    ? candidate.source_asset_ids.filter((id) => typeof id === 'string' && id.trim())
    : [];
  return sa.length > 0;
}

export async function POST(_req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const denied = assertReviewAuthorized(_req);
  if (denied) return denied;

  const { id } = await ctx.params;
  if (!id?.trim()) {
    return NextResponse.json({ error: 'Missing id' }, { status: 400 });
  }

  const supabase = getSupabaseServiceRole();
  const { data: candidate, error: cErr } = await supabase
    .from('post_candidates')
    .select('id, post_type, hook, reel_instructions, source_asset_ids, source_drive_file_ids, status, publishing_job_id, ready_to_publish_at')
    .eq('id', id)
    .maybeSingle();

  if (cErr) {
    console.error('[render-reel]', cErr);
    return NextResponse.json({ error: cErr.message }, { status: 500 });
  }

  if (!candidate) {
    return NextResponse.json({ error: 'Candidate not found' }, { status: 404 });
  }

  if (candidate.post_type?.trim() !== 'reel') {
    return NextResponse.json({ error: 'Candidate is not a reel.' }, { status: 400 });
  }

  if (!isRenderableReel(candidate)) {
    return NextResponse.json(
      { error: 'Reel has no renderable clip spec or source assets.' },
      { status: 400 },
    );
  }

  const riRaw =
    candidate.reel_instructions != null && typeof candidate.reel_instructions === 'object'
      ? (candidate.reel_instructions as Record<string, unknown>)
      : {};
  if (riRaw.timeline || riRaw.timelineEdited) {
    if (candidate.publishing_job_id || candidate.ready_to_publish_at ||
        !['needs_review', 'needs_rewrite', 'approved', 'produced'].includes(candidate.status)) {
      return NextResponse.json({ error: 'This Reel is locked for publishing.' }, { status: 409 });
    }
    const body = await _req.json().catch(() => null);
    if (!riRaw.timelineRevision || (body?.timelineRevision !== undefined &&
        body.timelineRevision !== riRaw.timelineRevision)) {
      return NextResponse.json({ error: 'The edit changed. Reload the latest timeline.' }, { status: 409 });
    }
    try {
      await checkTimelineSources(supabase, asTimeline(riRaw.timeline));
    } catch (e) { return timelineFailure(e); }
  }
  const ri = riRaw.timeline ? riRaw : normalizeReelSpecOverlay(riRaw, candidate.hook ?? null);
  const sa = Array.isArray(candidate.source_asset_ids)
    ? (candidate.source_asset_ids as string[])
    : [];
  const sd = Array.isArray(candidate.source_drive_file_ids)
    ? (candidate.source_drive_file_ids as string[])
    : [];
  const now = new Date().toISOString();

  const { error: pjErr } = await supabase.from('production_jobs').upsert(
    {
      post_candidate_id: id,
      production_type: 'reel',
      status: 'queued',
      source_asset_ids: sa,
      source_drive_file_ids: sd,
      instructions: ri,
      reel_specification: ri,
      output_video_url: null,
      output_drive_file_id: null,
      thumbnail_url: null,
      render_log: null,
      render_strategy: null,
      error_message: null,
      updated_at: now,
    },
    { onConflict: 'post_candidate_id,production_type' },
  );
  if (pjErr) {
    console.error('[render-reel] production_jobs upsert', pjErr);
    return NextResponse.json({ error: pjErr.message }, { status: 500 });
  }

  const { error: thumbClearErr } = await supabase
    .from('post_candidates')
    .update({ cover_thumbnail_url: null, updated_at: now })
    .eq('id', id);
  if (thumbClearErr) {
    console.warn('[render-reel] clear candidate thumbnail', thumbClearErr.message);
  }

  const dispatch = await dispatchGithubWorkflow('render-reels.yml')
    .catch(() => ({ ok: false as const, error: 'Could not reach the render worker.' }));
  const retryMessage = 'The worker could not start. Retry rendering in Studio.';
  if (!dispatch.ok) {
    console.warn('[render-reel] dispatch failed', dispatch.error);
    if (riRaw.timeline) {
      // The workflow is dispatch-only. Reopening the timeline must not leave
      // the render button disabled forever if this request couldn't start it.
      const { error } = await supabase.from('production_jobs')
        .update({ status: 'failed', error_message: retryMessage, updated_at: new Date().toISOString() })
        .eq('post_candidate_id', id).eq('production_type', 'reel')
        .eq('status', 'queued').eq('updated_at', now)
        .eq('reel_specification->>timelineRevision', riRaw.timelineRevision);
      if (error) console.warn('[render-reel] update dispatch status', error.message);
    }
  }

  const { data: job, error: jobErr } = await supabase
    .from('production_jobs')
    .select('*')
    .eq('post_candidate_id', id)
    .eq('production_type', 'reel')
    .maybeSingle();

  if (jobErr) {
    console.error('[render-reel] read job', jobErr);
    return NextResponse.json({ error: jobErr.message }, { status: 500 });
  }

  return NextResponse.json({
    ok: true,
    message: dispatch.ok ? 'Render started' : retryMessage,
    dispatched: dispatch.ok,
    candidate_id: id,
    job,
  });
}
