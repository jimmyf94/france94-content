import type { SupabaseClient } from '@supabase/supabase-js';
import {
  createTaggedStory, getStoryAccount, publishTaggedStory, StoryGraphError, storyContainerStatus,
} from '@fr94/publishing/instagram-story';

import { storyVideoPath } from './story-video';
import type { StoryPublishInfo } from './strava-stories';

type Approval = {
  confirm: true;
  actor: string;
  username: string;
  attempts: number;
  export_revision: string;
};
type Claim = { id: string; token: string; username: string };
type Processing = {
  defer?: (task: () => Promise<void>) => void;
  videoPath?: typeof storyVideoPath;
};
const drafts = 'strava_story_drafts';
const lifetime = 300_000;
const preparing = (username: string): StoryPublishInfo => ({ state: 'publishing', username });
const timedOut = 'Instagram didn’t finish preparing this Story. No publish request was sent.';

const now = () => new Date().toISOString();
const unavailable = (message?: string): StoryPublishInfo => ({ state: 'unavailable', username: null, message });
const uncertain = (username: string | null): StoryPublishInfo => ({
  state: 'uncertain', username, message: 'Instagram hasn’t confirmed the result. Studio won’t resubmit this Story.',
});
const changed = 'This draft changed. Refresh and review the current preview.';

function published(username: string, tagFailed: boolean | null): StoryPublishInfo {
  return {
    state: 'published', username,
    message: tagFailed ? 'Instagram posted the Story without the @france94tri tag.'
      : tagFailed === null ? 'Check Instagram to confirm the @france94tri tag.' : undefined,
  };
}

async function recordPublication(db: SupabaseClient, claim: Claim, receipt?: { id: string; tagFailed: boolean }) {
  const at = now();
  const { error, data } = await db.from(drafts).update({
    status: 'shared', reviewed_at: at, ig_published_at: at,
    ...(receipt && { ig_media_id: receipt.id, ig_tag_failed: receipt.tagFailed }),
  }).eq('id', claim.id).eq('ig_publish_token', claim.token).select('id').maybeSingle();
  // A lost write still leaves the submit marker intact. GET can reconcile it.
  if (error || !data) return uncertain(claim.username);
  return published(claim.username, receipt?.tagFailed ?? null);
}

async function release(db: SupabaseClient, claim: Claim, message: string, rejectedContainer?: string): Promise<StoryPublishInfo> {
  const query = db.from(drafts).update({
    ig_publish_token: null, ig_started_at: null, ig_approved_by: null, ig_username: null,
    ig_account_id: null, ig_container_id: null, ig_submit_at: null,
  }).eq('id', claim.id).eq('ig_publish_token', claim.token).is('ig_published_at', null);
  if (rejectedContainer) query.eq('ig_container_id', rejectedContainer);
  else query.is('ig_submit_at', null);
  const { data, error } = await query.select('id').maybeSingle();
  if (error || !data) return uncertain(claim.username);
  return { state: 'failed', username: claim.username, message };
}

// Opening the review or checking status can reconcile a receipt, never send a Story.
async function reconcile(db: SupabaseClient, claim: Claim, started: string, submitted: string | null, container: string | null): Promise<StoryPublishInfo> {
  const { username } = claim;
  if (!submitted) {
    if (Date.now() - Date.parse(started) < lifetime) return preparing(username);
    return release(db, claim, 'Preparation timed out before submission. Review and confirm again.');
  }
  if (!container) return uncertain(username);
  const status = await storyContainerStatus(container).catch(() => null);
  if (status === 'PUBLISHED') return recordPublication(db, claim);
  if ((status === 'FINISHED' || status === 'IN_PROGRESS') && Date.now() - Date.parse(submitted) < 15_000) {
    return preparing(username);
  }
  if (status === 'ERROR' || status === 'EXPIRED') {
    return release(db, claim, 'Instagram did not publish this Story. Review it before trying again.', container);
  }
  return uncertain(username);
}

async function eligible(db: SupabaseClient, id: string, approval: Approval) {
  const { data, error } = await db.from('strava_story_matches').select('id,media_type,media_id')
    .eq('id', id).eq('status', 'ready').eq('attempts', approval.attempts)
    .eq('export_revision', approval.export_revision).eq('refresh_requested', false).maybeSingle();
  if (error) throw error;
  return data;
}

export async function runStoryPublish(
  db: SupabaseClient, id: string, approval?: Approval, owner = true, processing: Processing = {},
): Promise<StoryPublishInfo> {
  // Leave time for the final eligibility check, one publish call and receipt.
  const deadline = Date.now() + lifetime - 35_000;
  const { data: row, error } = await db.from(drafts)
    .select('status,attempts,export_revision,refresh_requested,ig_publish_token,ig_username,ig_started_at,ig_submit_at,ig_container_id,ig_published_at,ig_tag_failed')
    .eq('id', id).maybeSingle();
  if (error) throw error;
  if (!row) return unavailable(changed);
  if (row.ig_published_at) return published(row.ig_username, row.ig_tag_failed);
  if (row.ig_publish_token) {
    return reconcile(db, { id, token: row.ig_publish_token, username: row.ig_username },
      row.ig_started_at, row.ig_submit_at, row.ig_container_id);
  }
  if (row.status !== 'ready') return unavailable();
  if (row.refresh_requested || (approval && (row.attempts !== approval.attempts ||
      row.export_revision !== approval.export_revision))) return unavailable(changed);
  if (!owner) return unavailable('Only the Studio owner can publish directly.');

  let account;
  try {
    account = await getStoryAccount();
  } catch (e) {
    return unavailable(e instanceof StoryGraphError ? e.message : 'Instagram is unavailable.');
  }
  const { username } = account;
  if (!approval) return { state: 'available', username };
  if (approval.confirm !== true || !approval.actor || approval.username !== username) {
    return unavailable('Check the connected account and confirm again after refreshing.');
  }

  const media = await eligible(db, id, approval);
  if (!media) return unavailable(changed);
  const claim = { id, token: crypto.randomUUID(), username };
  const acquired = await db.from(drafts).update({
    ig_publish_token: claim.token, ig_started_at: now(), ig_approved_by: approval.actor,
    ig_username: username, ig_account_id: account.id,
  }).eq('id', id).eq('status', 'ready').eq('attempts', approval.attempts)
    .eq('export_revision', approval.export_revision).eq('refresh_requested', false)
    .is('ig_publish_token', null).is('ig_published_at', null).select('id').maybeSingle();
  if (acquired.error || !acquired.data) return uncertain(username);

  try {
    const mediaId = media.media_id ?? id;
    const path = media.media_type === 'video' ?
      await (processing.videoPath ?? storyVideoPath)(db, mediaId, approval.attempts) : mediaId + '.jpg';
    const signed = await db.storage.from('strava-stories').createSignedUrl(path, 900);
    if (!signed.data?.signedUrl) return release(db, claim, 'Studio couldn’t load the private media.');
    if (!await eligible(db, id, approval)) return release(db, claim, changed);
    const container = await createTaggedStory(account.id, media.media_type, signed.data.signedUrl);
    const saved = await db.from(drafts).update({ ig_container_id: container })
      .eq('id', id).eq('ig_publish_token', claim.token).eq('status', 'ready')
      .is('ig_container_id', null).is('ig_submit_at', null).select('id').maybeSingle();
    if (saved.error || !saved.data) return release(db, claim, changed);

    // A GET, refresh, duplicate approval or worker can never start this task.
    // Only the owner request which acquired the claim can continue its upload.
    const finish = async (delayed: boolean): Promise<StoryPublishInfo> => {
      let submitted = false;
      try {
        for (let poll = 0; poll < 5; poll++) {
          if (delayed) {
            if (Date.now() + 60_000 >= deadline) break;
            await new Promise(resolve => setTimeout(resolve, 60_000));
          }
          if (Date.now() >= deadline) break;
          const status = await storyContainerStatus(container).catch((e: unknown) => {
            // A lost status read is safe to repeat. Never repeat media_publish.
            if (e instanceof StoryGraphError && !e.code) return 'IN_PROGRESS';
            throw e;
          });
          if (status === 'IN_PROGRESS') {
            // Preserve quick photo posts when only a short processing step remains.
            if (!delayed && media.media_type === 'image' && poll < 2) {
              await new Promise(resolve => setTimeout(resolve, 3_000));
              continue;
            }
            if (!delayed && processing.defer) {
              processing.defer(async () => { await finish(true); });
              return preparing(username);
            }
            delayed = true;
            continue;
          }
          if (status === 'PUBLISHED') return uncertain(username);
          if (status !== 'FINISHED') {
            return release(db, claim, status === 'EXPIRED'
              ? 'The Instagram upload expired. Nothing was posted.'
              : 'Instagram rejected the Story media before publication. Nothing was posted.');
          }

          if (delayed) {
            const current = await getStoryAccount();
            if (current.id !== account.id || current.username !== username) {
              return release(db, claim, 'The connected account changed. Nothing was posted.');
            }
          }
          if (!await eligible(db, id, approval)) return release(db, claim, changed);
          if (Date.now() >= deadline) break;
          // Atomically bind this approval to this exact actor, account, media
          // revision and container. A lost response must never replay a submit.
          const marked = await db.from(drafts).update({ ig_submit_at: now() })
            .eq('id', id).eq('status', 'ready').eq('ig_publish_token', claim.token)
            .eq('ig_account_id', account.id).eq('ig_approved_by', approval.actor)
            .eq('ig_container_id', container).eq('ig_username', username).is('ig_submit_at', null)
            .eq('attempts', approval.attempts).eq('export_revision', approval.export_revision)
            .eq('refresh_requested', false).select('id').maybeSingle();
          if (marked.error || !marked.data) return release(db, claim, changed);

          submitted = true;
          const receipt = await publishTaggedStory(account.id, container);
          return await recordPublication(db, claim, receipt);
        }
        return release(db, claim, timedOut);
      } catch (e) {
        if (submitted) return uncertain(username);
        return release(db, claim, e instanceof StoryGraphError ? e.message : timedOut);
      }
    };
    return await finish(false);
  } catch (e) {
    return release(db, claim, e instanceof StoryGraphError ? e.message : 'No publish request was sent. Check the preview and try again.');
  }
}
