import assert from 'node:assert/strict';
import test from 'node:test';
import type { SupabaseClient } from '@supabase/supabase-js';
import { assessPublishingEligibility } from './eligibility.js';
import { findProducedReelRender, matchesTimelineRevision } from './reel-publish.js';
import type { PostCandidateRow } from './types.js';

const original = { timeline: { version: 1 }, timelineRevision: 'initial', timelineEdited: false };
const edited = { timeline: { version: 1 }, timelineRevision: 'latest', timelineEdited: true };
const candidate: PostCandidateRow = {
  id: 'post', status: 'approved', post_type: 'reel', caption_fr: '', caption_en: '', hashtags: [],
  story_frames: null, carousel_slides: null, static_post_instructions: null,
  source_asset_ids: ['mp4'], source_drive_file_ids: ['drive'], reel_instructions: original,
};
const media = [{ asset_id: 'mp4', drive_file_id: 'drive', order: 1, media_type: 'video', mime_type: 'video/mp4' }];

test('recovered originals can still publish without rendering, user edits cannot', () => {
  assert.ok(assessPublishingEligibility(candidate, media).ok);
  const draft = { ...candidate, reel_instructions: edited };
  assert.equal(assessPublishingEligibility(draft, media).ok, false);
  assert.ok(assessPublishingEligibility(draft, media, { hasProducedReelRender: true }).ok);
});

test('render lookup ignores stale jobs, including pre-editor and missing revisions', async () => {
  let strategy = 'ffmpeg-deterministic-v2';
  const request = {
    select: () => request, eq: () => request,
    maybeSingle: async () => ({ data: { output_video_url: 'https://test.invalid/reel.mp4',
      reel_specification: edited, render_strategy: strategy, render_log: { duration_seconds: 18 } } }),
  };
  const db = { from: () => request } as unknown as SupabaseClient;
  assert.ok(matchesTimelineRevision({ version: 'clips-v1' }, {}));
  assert.equal(matchesTimelineRevision(edited, null), false);
  assert.equal(matchesTimelineRevision({ timeline: {} }, { timeline: {} }), false);
  assert.equal(await findProducedReelRender(db, 'post', edited), null);
  strategy = 'ffmpeg-timeline-v1';
  assert.equal(await findProducedReelRender(db, 'post', original), null);
  assert.equal(await findProducedReelRender(db, 'post', { ...edited, timelineRevision: 'other' }), null);
  assert.equal((await findProducedReelRender(db, 'post', edited))?.durationSeconds, 18);
});
