import 'dotenv/config';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { drive_v3 } from 'googleapis';

import { fetchDriveFileMedia, maxAnalysisFileBytes } from './lib/drive-media-download.js';
import { getDriveClient } from './lib/google-drive-auth.js';
import { renderStravaStory } from './lib/strava-story-render.js';
import { withTempDir } from './lib/video-preprocess.js';
import { sendPushover } from './notify-ingest.js';

export type StoryMatch = {
  activity_id: number; export_revision: string; activity_date: string;
  root_id: string; folder_id: string; overlay_id: string; filename: string;
  asset_id: string; drive_file_id: string; media_type: 'image' | 'video';
  id: string | null; status: 'rendering' | 'ready' | null; attempts: number | null;
  media_id?: string; clip_variant?: number;
  discipline: string; distance_m: number | null; refresh_requested: boolean;
};

const drafts = 'strava_story_drafts';
const matches = 'strava_story_matches';

export function storyRecolor({ discipline, filename, sport_type }: Pick<StorySource, 'discipline' | 'filename' | 'sport_type'>) {
  const white = discipline === 'Swimming' || sport_type === 'VirtualRide';
  const color = white ? 'white' : 'orange';
  return filename.endsWith('_' + color + '.png') ? undefined : color;
}

export type StorySource = Pick<StoryMatch, 'root_id' | 'folder_id' | 'overlay_id' | 'filename' |
  'discipline' | 'drive_file_id' | 'media_type' | 'asset_id'> & { sport_type: string | null; clip_variant?: number };

export async function renderStoryFromDrive(drive: drive_v3.Drive, match: StorySource): Promise<Buffer> {
  const metadata = async (fileId: string) => (await drive.files.get({
    fileId, supportsAllDrives: true, fields: 'name,mimeType,parents,trashed',
  })).data;
  const [folder, overlay] = await Promise.all([metadata(match.folder_id), metadata(match.overlay_id)]);
  if (folder.trashed || !folder.parents?.includes(match.root_id) || overlay.trashed ||
      overlay.mimeType !== 'image/png' || overlay.name !== match.filename ||
      !overlay.parents?.includes(match.folder_id)) throw new Error('Overlay moved or unavailable');

  return withTempDir('fr94-story-source-', async dir => {
    const sourcePath = join(dir, 'source');
    const overlayPath = join(dir, 'overlay.png');
    const outputPath = join(dir, match.media_type === 'image' ? 'story.jpg' : 'story.mp4');
    await writeFile(overlayPath, await fetchDriveFileMedia(drive, match.overlay_id, 10 * 1024 * 1024));
    await writeFile(sourcePath, await fetchDriveFileMedia(drive, match.drive_file_id, maxAnalysisFileBytes()));
    await renderStravaStory({
      sourcePath, overlayPath, outputPath, mediaType: match.media_type, clipVariant: match.clip_variant,
      discipline: match.discipline, sportType: match.sport_type, recolor: storyRecolor(match),
    });
    return readFile(outputPath);
  });
}

// Inserts claim a workout and its asset together. Retries compare the attempt
// number, so duplicate dispatches cannot both render or notify for one claim.
async function claim(db: SupabaseClient, row: StoryMatch) {
  const attempt = (row.attempts ?? 0) + 1;
  const delayMinutes = Math.min(120, 15 * 2 ** (attempt - 1));
  const lease = {
    attempts: attempt,
    next_attempt_at: new Date(Date.now() + delayMinutes * 60_000).toISOString(),
  };
  const query = row.id ?
    db.from(drafts).update({ ...lease, status: row.status, export_revision: row.export_revision })
      .eq('id', row.id).eq('attempts', row.attempts!).in('status', ['rendering', 'ready'])
      .eq('asset_id',row.asset_id).eq('refresh_requested',row.refresh_requested)
      .is('ig_publish_token', null).is('ig_published_at', null)
      .lte('next_attempt_at', new Date().toISOString()) :
    db.from(drafts).insert({
      activity_id: row.activity_id, asset_id: row.asset_id, export_revision: row.export_revision, ...lease,
    });
  const { data, error } = await query.select('id').maybeSingle();
  if (error?.code === '23505') return null;
  if (error) throw error;
  return data && { id: data.id as string, attempt };
}

export async function prepareStories(db: SupabaseClient, compose: (row: StoryMatch & StorySource) => Promise<Buffer>) {
  const { data, error } = await db.from(matches).select('*').eq('due', true)
    .order('activity_id', { ascending: false }).limit(6);
  if (error) throw error;
  const result = { rendered: 0, notified: 0, failed: 0 };
  for (const row of data as StoryMatch[]) {
    let step = 'claim';
    try {
      const lease = await claim(db, row);
      if (!lease) continue;
      const { id, attempt } = lease;
      if (row.status !== 'ready' || row.refresh_requested) {
        // The match groups all rides under Cycling. A stats-only file can also
        // belong to an outdoor ride, so use the matched Strava export itself.
        let sport_type: string | null = null;
        if (row.discipline === 'Cycling') {
          step = 'check cycling activity';
          const activity = await db.from('workout_overlay_gallery').select('sport_type')
            .eq('id', row.activity_id).eq('revision', row.export_revision).single();
          if (activity.error || !activity.data?.sport_type) throw new Error('Cycling export unavailable');
          sport_type = activity.data.sport_type;
        }
        step = 'compose';
        const bytes = await compose({ ...row, sport_type });
        const video = row.media_type === 'video';
        step = 'upload';
        const upload = await db.storage.from('strava-stories').upload((row.media_id ?? id) + (video ? '.mp4' : '.jpg'), bytes, {
          contentType: video ? 'video/mp4' : 'image/jpeg', upsert: true, cacheControl: '0',
        });
        if (upload.error) throw upload.error;
        // A refresh replaces the object in place. Keep the existing review link
        // live until upload succeeds, then notify once for the new version.
        const saved = await db.from(drafts).update({
          status: 'ready', ...(row.refresh_requested ? { refresh_requested: false, notified_at: null } : {}),
        }).eq('id', id).eq('attempts', attempt).eq('asset_id', row.asset_id)
          .is('ig_publish_token',null).is('ig_published_at',null).eq('status', row.status ?? 'rendering').select('id').single();
        if (saved.error) throw saved.error;
        result.rendered++;
      }
      // A withdrawal or dismissal during composition must cancel the push.
      step = 'verify';
      const current = await db.from(matches).select('id').eq('id', id).eq('status', 'ready')
        .eq('attempts', attempt).eq('needs_notice', true).maybeSingle();
      if (current.error) throw current.error;
      if (!current.data) continue;
      step = 'pushover';
      const distance = row.distance_m ? ' · ' + Number((row.distance_m / 1000).toFixed(2)) + ' km' : '';
      const sent = await sendPushover({
        title: 'France94 · Story ready to review', storyId: id,
        message: row.discipline + distance + ' · ' + row.activity_date + '\n' +
          (row.media_type === 'video' ? 'Video' : 'Photo') + ' with Strava overlay. Review in Studio to publish directly or add @france94tri and france94.fr in Instagram.',
      });
      if (sent !== 'sent') throw new Error('Delivery failed');
      step = 'receipt';
      const receipt = await db.from(drafts).update({ notified_at: new Date().toISOString() })
        .eq('id', id).eq('attempts', attempt).select('id').single();
      if (receipt.error) throw receipt.error;
      result.notified++;
    } catch {
      // Public Actions logs must never contain media identifiers, titles, signed links or credentials.
      console.warn('Story step failed:', step);
      result.failed++;
    }
  }
  return result;
}

// Compare at most two additional finished Stories per run. These jobs never
// change the draft, post to Instagram, or trigger a second notification.
export async function prepareStoryPreviews(db: SupabaseClient, compose: (row: StorySource) => Promise<Buffer>) {
  const options = 'strava_story_options';
  const { data, error } = await db.from(options).select('*').eq('due', true)
    .order('position').order('id').limit(2);
  if (error) throw error;
  const result = { rendered: 0, failed: 0 };
  for (const row of data) {
    try {
      const lease = await db.rpc('claim_story_preview', {
        p_id: row.id, p_asset: row.asset_id, p_key: row.source_key,
      });
      if (lease.error) throw lease.error;
      if (!lease.data) continue;
      const bytes = await compose(row);
      const current = await db.from(options).select('id').eq('selected', false)
        .eq('id', row.id).eq('asset_id', row.asset_id).eq('source_key', row.source_key).maybeSingle();
      if (current.error) throw current.error;
      if (!current.data) continue;

      const video = row.media_type === 'video';
      const path = lease.data + (video ? '.mp4' : '.jpg');
      const bucket = db.storage.from('strava-stories');
      const upload = await bucket.upload(path, bytes, {
        contentType: video ? 'video/mp4' : 'image/jpeg', upsert: true, cacheControl: '0',
      });
      if (upload.error) throw upload.error;
      const saved = await db.from('strava_story_previews').update({ ready: true })
        .eq('draft_id', row.id).eq('asset_id', row.asset_id).eq('source_key', row.source_key)
        .eq('render_id', lease.data).select('render_id').maybeSingle();
      if (saved.error) throw saved.error;
      if (saved.data) result.rendered++;
      else await bucket.remove([path]);
    } catch {
      console.warn('Could not prepare an alternate Story.');
      result.failed++;
    }
  }
  return result;
}

async function main() {
  const db = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  let drive: drive_v3.Drive | undefined;
  const compose = async (row: StorySource) => renderStoryFromDrive(drive ??= await getDriveClient(), row);
  const result = await prepareStories(db, compose);
  console.log('Story drafts:', result);
  const previews = await prepareStoryPreviews(db, compose);
  console.log('Alternate Stories:', previews);
  if (result.failed || previews.failed) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    console.error('Unable to check Strava Story drafts.');
    process.exitCode = 1;
  });
}
