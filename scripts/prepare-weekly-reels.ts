import 'dotenv/config';
import { pathToFileURL } from 'node:url';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { fetchDriveFileMedia } from './lib/drive-media-download.js';
import { getDriveClient } from './lib/google-drive-auth.js';
import { renderStoryFromDrive, type StorySource } from './prepare-strava-stories.js';
import { renderWeeklyReel, type WeeklyCut } from './lib/weekly-reel-render.js';
import { sendPushover } from './notify-ingest.js';

export type WeeklyJob = {
  story_keys: string[]; week_start: string; week_end: string; week_number: number; source_hash: string;
  parent_id: string; folder_id: string; filename: string; stack_id: string;
  id: string | null; attempts: number | null; status: 'rendering' | 'ready' | null; notice_only: boolean;
};

const drafts = 'weekly_reel_drafts';
const afterMinutes = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();

export type WeeklyStory = StorySource & {
  story_id: string | null; story_key: string; reuse_file: boolean; checksum: string | null;
  start_date_local: string; activity_id: number;
};

export async function savedStory(db: SupabaseClient, story: WeeklyStory) {
  if (!story.story_id || !story.reuse_file) throw new Error('Missing current Story');
  const ext = story.media_type === 'video' ? '.mp4' : '.jpg';
  const { data, error } = await db.storage.from('strava-stories').download(story.story_id + ext);
  if (error || !data.size) throw new Error('Story unavailable');
  return Buffer.from(await data.arrayBuffer());
}

async function composeFromDrive(db: SupabaseClient, job: WeeklyJob, stories: WeeklyStory[]) {
  const drive = await getDriveClient();
  const metadata = async (fileId: string) => (await drive.files.get({
    fileId, supportsAllDrives: true, fields: 'name,mimeType,parents,trashed,md5Checksum',
  })).data;
  const [folder, stack] = await Promise.all([metadata(job.folder_id), metadata(job.stack_id)]);
  if (folder.trashed || !folder.parents?.includes(job.parent_id) || stack.trashed ||
      !stack.parents?.includes(job.folder_id) || stack.name !== job.filename ||
      stack.mimeType !== 'video/webm') throw new Error('Missing weekly export');
  const bytes = await fetchDriveFileMedia(drive, job.stack_id, 20 * 1024 * 1024);
  return renderWeeklyReel(bytes, stories, async asset => {
    if (asset.reuse_file) return savedStory(db, asset);
    // Refresh changed graphics or reconstruct a pre-Studio week in memory.
    // Never create a Story record or touch the original Story media here.
    const source = await metadata(asset.drive_file_id);
    if (source.trashed || (asset.checksum && source.md5Checksum !== asset.checksum)) {
      throw new Error('Source changed');
    }
    return renderStoryFromDrive(drive, asset);
  });
}

// The initial lease exceeds the job timeout. A delivery retry keeps the original
// file version. A fresh export replaces only an unreviewed draft.
async function claim(db: SupabaseClient, row: WeeklyJob) {
  const attempt = (row.attempts ?? 0) + (row.notice_only ? 0 : 1);
  const next_attempt_at = afterMinutes(row.notice_only ? 25 : Math.min(360, 25 * 2 ** (attempt - 1)));
  const revision = { attempts: attempt, source_hash: row.source_hash, stack_id: row.stack_id, next_attempt_at };
  const query = row.id ?
    db.from(drafts).update(row.notice_only ? { next_attempt_at } : { ...revision, status: 'rendering' })
      .eq('id', row.id).eq('status', row.status!).eq('attempts', row.attempts!)
      .is('reviewed_at', null).lte('next_attempt_at', afterMinutes(0)) :
    db.from(drafts).insert({ ...revision, week_start: row.week_start });
  const { data, error } = await query.select('id').maybeSingle();
  if (error?.code === '23505') return null;
  if (error) throw error;
  return data && { id: data.id as string, attempt };
}

async function storiesFor(db: SupabaseClient, job: WeeklyJob) {
  const { data, error } = await db.from('weekly_reel_stories').select('*')
    .eq('week_start', job.week_start).order('start_date_local').order('activity_id');
  if (error) throw error;
  const stories = data as WeeklyStory[];
  return stories.length > 0 && stories.length === job.story_keys.length &&
    stories.every((s, i) => s.story_key === job.story_keys[i]) ? stories : null;
}

async function stillEligible(db: SupabaseClient, job: WeeklyJob) {
  const [week, current] = await Promise.all([
    db.from('weekly_reel_weeks').select('week_start').eq('week_start', job.week_start)
      .eq('source_hash', job.source_hash).eq('stack_id', job.stack_id).maybeSingle(),
    storiesFor(db, job),
  ]);
  if (week.error) throw week.error;
  return !!week.data && !!current;
}

export async function prepareWeeklyReel(
  db: SupabaseClient,
  compose: (job: WeeklyJob, stories: WeeklyStory[]) => Promise<WeeklyCut> =
    (job, stories) => composeFromDrive(db, job, stories),
  notify: typeof sendPushover = sendPushover,
) {
  const result = { rendered: 0, notified: 0, failed: 0 };
  let step = 'queue';
  try {
    const { data, error } = await db.from('weekly_reel_queue').select('*').limit(1).maybeSingle();
    if (error) throw error;
    if (!data) return result;
    const job = data as WeeklyJob;
    step = 'claim';
    const lease = await claim(db, job);
    if (!lease) return result;
    const { id, attempt } = lease;
    if (!job.notice_only) {
      step = 'select';
      const stories = await storiesFor(db, job);
      if (!stories) return result;
      step = 'compose';
      const cut = await compose(job, stories);
      step = 'recheck';
      if (cut.assetIds.length !== stories.length || cut.assetIds.some((id, i) => id !== stories[i].asset_id)) {
        throw new Error('Incomplete Story sequence');
      }
      if (!await stillEligible(db, job)) return result;
      step = 'upload';
      const bucket = db.storage.from('weekly-reels');
      const path = id + '-' + attempt + '.mp4';
      const upload = await bucket.upload(path, cut.mp4, {
        contentType: 'video/mp4', upsert: false, cacheControl: '0',
      });
      if (upload.error) throw upload.error;
      step = 'save';
      const saved = await db.from(drafts).update({
        status: 'ready', asset_ids: cut.assetIds, story_keys: job.story_keys, rendered_at: afterMinutes(0),
        video_count: cut.videoCount, photo_count: cut.photoCount,
        duration_seconds: Math.round(cut.seconds * 100) / 100, next_attempt_at: afterMinutes(15),
      }).eq('id', id).eq('status', 'rendering').eq('attempts', attempt).select('id').maybeSingle();
      if (saved.error) throw saved.error;
      if (!saved.data) {
        await bucket.remove([path]);
        return result;
      }
      result.rendered++;
      if (attempt > 1) await bucket.remove([id + '-' + (attempt - 1) + '.mp4']);
    }
    step = 'verify';
    const [review, pending] = await Promise.all([
      db.from('weekly_reel_reviews').select('video_count,photo_count,duration_seconds')
        .eq('id', id).eq('attempts', attempt).eq('status', 'ready').maybeSingle(),
      db.from(drafts).select('id').eq('id', id).eq('attempts', attempt).eq('status', 'ready')
        .is('notified_at', null).is('reviewed_at', null).maybeSingle(),
    ]);
    if (review.error || pending.error) throw review.error || pending.error;
    if (!review.data || !pending.data) return result;
    step = 'pushover';
    const { video_count, photo_count, duration_seconds } = review.data;
    const count = video_count + photo_count;
    const sent = await notify({
      title: 'France94 · Weekly Reel ready', weeklyReelId: id,
      message: 'S' + job.week_number + ' · ' + Math.round(duration_seconds) + 's · ' +
        count + (count === 1 ? ' Story' : ' Stories') + ' + weekly recap' + '\nReview your private draft in Studio.',
    });
    if (sent !== 'sent') throw new Error('Delivery failed');
    step = 'receipt';
    const receipt = await db.from(drafts).update({ notified_at: afterMinutes(0) })
      .eq('id', id).eq('attempts', attempt).select('id').single();
    if (receipt.error) throw receipt.error;
    result.notified++;
  } catch {
    // Public workflow logs must not include source names, links or private metadata.
    console.warn('Weekly Reel step failed:', step);
    result.failed++;
  }
  return result;
}

async function main() {
  const db = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const result = await prepareWeeklyReel(db);
  console.log('Weekly Reel drafts:', result);
  if (result.failed) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    console.error('Unable to check weekly Reel drafts.');
    process.exitCode = 1;
  });
}
