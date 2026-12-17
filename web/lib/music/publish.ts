import type { SupabaseClient } from '@supabase/supabase-js';
import { graphApiVersion, requireInstagramEnv } from '@fr94/publishing/instagram-graph';
import { getStoryAccount, storyContainerStatus as containerStatus } from '@fr94/publishing/instagram-story';

import { validReelId } from '../weekly-reels';
import { cleanReel } from './clean';
import { getInstagramAudio } from './instagram';

type Approval = {
  id: string;
  attempts: number;
  actor: string;
  audioId: string;
  username: string;
  caption: string;
  confirm: true;
};

type Result = { state: 'published' | 'uncertain' | 'failed'; message: string };

const drafts = 'weekly_reel_drafts';
const graphId = /^[1-9]\d{0,19}$/;
const failed = (message: string): Result => ({ state: 'failed', message });
const changed = failed('The Reel or its music changed. Refresh and review the current selection.');
const uncertain: Result = {
  state: 'uncertain',
  message: 'Studio can’t confirm the result. Check Instagram. Studio won’t resubmit this Reel.',
};

// A silent export prevents the weekly master from playing under Meta's selected track.
// https://developers.facebook.com/docs/instagram-platform/content-publishing/audio-api
async function post(account: string, endpoint: 'media' | 'media_publish', form: Record<string, string>) {
  const { igUserId, accessToken } = requireInstagramEnv();
  if (account !== igUserId || !graphId.test(account)) throw new Error('Instagram account changed');
  const version = graphApiVersion();
  const api = /^v\d{1,3}\.0$/.test(version) && Number(version.slice(1)) >= 25 ? version : 'v25.0';
  const response = await fetch(`https://graph.facebook.com/${api}/${account}/${endpoint}`, {
    method: 'POST', headers: { Authorization: 'Bearer ' + accessToken }, body: new URLSearchParams(form),
    cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(10_000),
  });
  const result = await response.json();
  if (!response.ok || result?.error || typeof result?.id !== 'string' || !graphId.test(result.id)) {
    throw new Error('Unconfirmed Instagram request');
  }
  return result.id as string;
}

async function current(db: SupabaseClient, approval: Approval) {
  const { id, attempts, actor, audioId } = approval;
  const [reel, pick] = await Promise.all([
    db.from('weekly_reel_reviews').select('id').eq('id', id).eq('attempts', attempts)
      .eq('status', 'ready').maybeSingle(),
    db.from('studio_music_picks').select('track_id,cue_ms').eq('reel_id', id).eq('attempts', attempts)
      .eq('user_id', actor).eq('provider', 'instagram').eq('track_id', audioId).maybeSingle(),
  ]);
  // Instagram's publishing API chooses placement, so even a saved zero-second cue needs the manual handoff.
  return !reel.error && !!reel.data && !pick.error && pick.data?.cue_ms === null;
}

// Called only from the verified owner's explicit confirmation POST. No worker or GET can submit.
export async function publishMusicReel(db: SupabaseClient, approval: Approval): Promise<Result> {
  const { id, attempts, actor, audioId, username, caption } = approval;
  if (approval.confirm !== true || !validReelId(id) || !validReelId(actor) ||
      !Number.isSafeInteger(attempts) || attempts < 1 || !graphId.test(audioId) ||
      typeof caption !== 'string' || caption.length > 2200) return failed('Review and confirm this version first.');

  const claim = crypto.randomUUID();
  const deadline = Date.now() + 55_000;
  let locked = false;
  let submitting = false;
  const release = async (result: Result) => {
    try {
      const row = await db.from(drafts).update({ music_claim: null, music_started_at: null })
        .eq('id', id).eq('music_claim', claim).is('music_submit_at', null).select('id').maybeSingle();
      return row.error || !row.data ? uncertain : result;
    } catch {
      return uncertain;
    }
  };

  try {
    const row = await db.from(drafts).select('music_claim,music_submit_at,music_media_id')
      .eq('id', id).eq('attempts', attempts).maybeSingle();
    if (row.error) return uncertain;
    if (!row.data) return changed;
    if (row.data.music_media_id) return { state: 'published', message: 'Instagram already published this Reel.' };
    if (row.data.music_submit_at) return uncertain;
    if (!await current(db, approval)) return changed;
    const [account, track] = await Promise.all([getStoryAccount(), getInstagramAudio(audioId)]);
    if (account.username !== username || track.id !== audioId) return failed('Check the Instagram account and track again.');

    // A crashed preparation may be reclaimed on a new approval. The previous request
    // cannot submit once its claim changes, even if it resumes after the timeout.
    const acquire = db.from(drafts).update({ music_claim: claim, music_started_at: new Date().toISOString() })
      .eq('id', id).eq('attempts', attempts).eq('status', 'ready')
      .is('music_submit_at', null).is('music_media_id', null);
    if (row.data.music_claim) {
      acquire.eq('music_claim', row.data.music_claim).lt('music_started_at', new Date(Date.now() - 180_000).toISOString());
    } else acquire.is('music_claim', null);
    const lock = await acquire.select('id').maybeSingle();
    if (lock.error || !lock.data) return uncertain;
    locked = true;

    const path = await cleanReel(db, id, attempts);
    if (!await current(db, approval)) return release(changed);
    const signed = await db.storage.from('weekly-reels').createSignedUrl(path, 600);
    const video = signed.data?.signedUrl;
    if (signed.error || !video || !video.startsWith('https://') || !URL.canParse(video)) {
      return release(failed('Studio couldn’t load the silent export.'));
    }
    const container = await post(account.id, 'media', {
      media_type: 'REELS', video_url: video, caption,
      audio_configuration: JSON.stringify({ audio_id: audioId, audio_volume: 100 }),
    });
    let status = await containerStatus(container);
    for (let poll = 0; status === 'IN_PROGRESS' && poll < 12 && Date.now() + 3000 < deadline; poll++) {
      await new Promise(resolve => setTimeout(resolve, 3000));
      status = await containerStatus(container);
    }
    if (status !== 'FINISHED' && status !== 'PUBLISHED') {
      return release(failed('Instagram couldn’t prepare the Reel. No publish request was sent.'));
    }

    // Check access, account and the exact saved choice after Meta processed the upload.
    if (status === 'FINISHED') {
      const latest = await getStoryAccount();
      if (account.id !== latest.id || latest.username !== username || !await current(db, approval)) return release(changed);
    } else {
      // An unexpected PUBLISHED status is a possible live post. Seal the draft without submitting.
      submitting = true;
    }
    const marked = await db.from(drafts).update({ music_submit_at: new Date().toISOString() })
      .eq('id', id).eq('attempts', attempts).eq('status', 'ready').eq('music_claim', claim)
      .is('music_submit_at', null).is('music_media_id', null).select('id').maybeSingle();
    if (status === 'PUBLISHED') return uncertain;
    if (marked.error || !marked.data) return release(changed);

    // From here even a timeout can mean a live Reel. Keep the durable marker on every error.
    submitting = true;
    const mediaId = await post(account.id, 'media_publish', { creation_id: container });
    const recorded = await db.from(drafts).update({
      status: 'shared', reviewed_at: new Date().toISOString(), music_media_id: mediaId,
    }).eq('id', id).eq('attempts', attempts).eq('music_claim', claim).is('music_media_id', null)
      .select('id').maybeSingle();
    if (recorded.error || !recorded.data) return uncertain;
    return { state: 'published', message: `Reel posted to @${username}.` };
  } catch {
    // Graph errors can echo signed media URLs. Do not log or forward upstream bodies.
    if (submitting) return uncertain;
    const problem = failed('Studio couldn’t prepare the Reel. Check the Instagram account, audio and video before confirming again.');
    return locked ? release(problem) : problem;
  }
}
