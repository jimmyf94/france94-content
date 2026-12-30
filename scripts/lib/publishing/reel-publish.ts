import type { SupabaseClient } from '@supabase/supabase-js';

import type { PostCandidateRow } from './types.js';

export type ReelTrialGraduationStrategy = 'MANUAL' | 'SS_PERFORMANCE';
export const TIMELINE_RENDER_STRATEGY = 'ffmpeg-timeline-v1';

export function isClipBasedReel(candidate: Pick<PostCandidateRow, 'reel_instructions'>): boolean {
  const ri = candidate.reel_instructions;
  if (ri == null || typeof ri !== 'object') return false;
  const o = ri as Record<string, unknown>;
  return o.version === 'clips-v1' && Array.isArray(o.clips) && o.clips.length > 0;
}

type TimelineSpec = {
  timeline?: unknown;
  timelineRevision?: string;
  timelineEdited?: boolean;
};

/** Recovered timelines can still publish their unmodified original MP4. */
export function requiresTimelineRender(instructions: unknown): boolean {
  return (instructions as TimelineSpec | null)?.timelineEdited === true;
}

/** A reused production job id must never make an earlier edit publishable. */
export function matchesTimelineRevision(current: unknown, rendered: unknown): boolean {
  const candidate = current as TimelineSpec | null;
  const spec = rendered as TimelineSpec | null;
  if (!candidate?.timeline && !spec?.timeline) {
    return !requiresTimelineRender(candidate) && !requiresTimelineRender(spec);
  }
  return !!candidate?.timeline && !!spec?.timeline && !!candidate.timelineRevision &&
    candidate.timelineRevision === spec.timelineRevision &&
    requiresTimelineRender(candidate) === requiresTimelineRender(spec);
}

export function parseReelTrialGraduationStrategy(
  raw: unknown,
): ReelTrialGraduationStrategy | null {
  if (raw === 'MANUAL' || raw === 'SS_PERFORMANCE') return raw;
  return null;
}

/** Rendered reel output (public bucket URL) for a candidate, if production finished. */
export async function findProducedReelRender(
  supabase: SupabaseClient,
  candidateId: string,
  instructions?: unknown,
): Promise<{ url: string; durationSeconds: number | null } | null> {
  const { data, error } = await supabase
    .from('production_jobs')
    .select('output_video_url, render_log, status, reel_specification, render_strategy')
    .eq('post_candidate_id', candidateId)
    .eq('production_type', 'reel')
    .eq('status', 'produced')
    .maybeSingle();
  if (error || !data) return null;
  if (!matchesTimelineRevision(instructions, data.reel_specification)) return null;
  // An older worker can copy the latest instructions while rendering raw clips.
  if (data.reel_specification?.timeline && data.render_strategy !== TIMELINE_RENDER_STRATEGY) return null;
  const url = typeof data.output_video_url === 'string' ? data.output_video_url.trim() : '';
  if (!url) return null;
  const log = (data.render_log ?? {}) as Record<string, unknown>;
  const dur = Number(log.duration_seconds);
  return { url, durationSeconds: Number.isFinite(dur) ? dur : null };
}
