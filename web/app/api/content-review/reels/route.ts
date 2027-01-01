import { randomUUID } from 'node:crypto';
import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { MAX_TIMELINE_CLIPS, timelineAssetIds } from '@fr94/reel-timeline';

import { studioRequest } from '@/lib/music/server';
import { newReelTimeline } from '@/lib/new-reel';
import { getSupabaseServiceRole } from '@/lib/supabase-server';
import { timelineAssets, TimelineError } from '@/lib/timeline-assets';
import { timelineFailure } from '@/lib/timeline-server';
import { queuePreviewBuild } from '@/lib/timeline-playback';
import { reelResponse, reviewAccess } from '@/lib/weekly-reels-server';

export const runtime = 'nodejs';

const createDraft = z.object({
  title: z.string().trim().min(1).max(160).regex(/^[^\p{Cc}\p{Zl}\p{Zp}]+$/u),
  assetIds: z.array(z.string().uuid().toLowerCase()).min(1).max(MAX_TIMELINE_CLIPS),
}).strict();

export async function POST(req: NextRequest) {
  const denied = await reviewAccess(req);
  if (denied) return denied;
  if (!studioRequest(req)) return reelResponse({ error: 'Create a Reel in Studio.' }, 403);
  const input = createDraft.safeParse(await req.json().catch(() => null));
  if (!input.success) {
    return reelResponse({ error: 'Enter a title of 1–160 characters and choose 1–40 videos or photos.' }, 400);
  }
  try {
    const db = getSupabaseServiceRole();
    const { title, assetIds } = input.data;
    const driveIds = new Map<string, string>();
    const assets = await timelineAssets(db, assetIds, driveIds);
    // Keep shot order and repeats. Trust only current, eligible server metadata.
    const sources = assetIds.map(assetId => {
      const source = assets.get(assetId);
      if (!source || source.kind === 'audio') {
        throw new TimelineError('A source is unavailable. Choose a processed video or photo.', 422);
      }
      return source;
    });
    const timeline = newReelTimeline(sources);
    const ids = timelineAssetIds(timeline);
    const now = new Date().toISOString();
    const id = randomUUID();
    const origin = 'studio-editor';
    const { error } = await db.from('post_candidates').insert({
      id, title, candidate_date: now.slice(0, 10), platform: 'instagram', post_type: 'reel',
      status: 'needs_review', updated_at: now,
      hook: null, concept_summary: 'Created in Studio', rationale: null,
      caption_fr: '', caption_en: null, hashtags: [], story_frames: [],
      carousel_slides: [], static_post_instructions: {},
      reel_instructions: {
        origin, timeline, timelineOriginal: timeline, timelineRevision: randomUUID(), timelineEdited: true,
      },
      source_asset_ids: ids, source_drive_file_ids: ids.map(assetId => driveIds.get(assetId)!),
      priority_score: 5, mission_score: 5, human_score: 5, sponsor_safety_score: 5, effort_score: 2,
      llm_model: origin, llm_raw: { origin },
    });
    if (error) throw error;
    queuePreviewBuild(timeline);
    return reelResponse({ id }, 201);
  } catch (e) { return timelineFailure(e); }
}
