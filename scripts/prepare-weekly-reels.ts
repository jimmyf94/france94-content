import 'dotenv/config';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { fetchDriveFileMedia, maxAnalysisFileBytes } from './lib/drive-media-download.js';
import { getDriveClient } from './lib/google-drive-auth.js';
import type { WeeklyVideo, WeeklyClip } from './lib/weekly-reel-plan.js';
import { renderWeeklyReel, type WeeklyCut } from './lib/weekly-reel-render.js';
import { sendPushover } from './notify-ingest.js';

export type WeeklyJob = {
  remix?: number; video_keys: string[]; week_start: string; week_end: string; week_number: number; source_hash: string;
  parent_id: string; folder_id: string; filename: string; recap_id: string;
  id: string | null; attempts: number | null; status: 'rendering' | 'ready' | null; notice_only: boolean;
};

const drafts = 'weekly_reel_drafts';
const afterMinutes = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();

// Mixkit Stock Music Free License. The worker verifies the exact recording
// so a corrupt transfer or a different master cannot silently shift the cuts.
const trackHash = '7c82480484f0e689bf7a3ef98c4eeef7e7502ef8bc3684363f2433a9b1c2e916';

export async function soundtrack(db: SupabaseClient) {
  const { data, error } = await db.from('weekly_reel_music').select('part,audio_base64')
    .eq('sha256', trackHash).order('part');
  if (error || !data?.length || data.some((row, i) => row.part !== i)) throw new Error('Missing weekly music');
  const bytes = Buffer.concat(data.map(row => Buffer.from(row.audio_base64, 'base64')));
  if (createHash('sha256').update(bytes).digest('hex') !== trackHash) throw new Error('Changed track');
  return bytes;
}

async function composeFromDrive(db: SupabaseClient, job: WeeklyJob, videos: WeeklyVideo[], clips: WeeklyClip[]) {
  const drive = await getDriveClient();
  const metadata = async (fileId: string) => (await drive.files.get({
    fileId, supportsAllDrives: true, fields: 'name,mimeType,parents,trashed,md5Checksum',
  })).data;
  const [folder, animation] = await Promise.all([metadata(job.folder_id), metadata(job.recap_id)]);
  if (folder.trashed || !folder.parents?.includes(job.parent_id) || animation.trashed ||
      !animation.parents?.includes(job.folder_id) || animation.name !== job.filename ||
      !/_bilan_(animation|grid_motion)_white\.webm$/.test(job.filename) || animation.mimeType !== 'video/webm') {
    console.warn('Recap folder or export unavailable');
    throw new Error('Missing weekly export');
  }
  const [recap, music] = await Promise.all([
    fetchDriveFileMedia(drive, job.recap_id, 20 * 1024 * 1024), soundtrack(db).catch(() => {
      console.warn('Music unavailable');
      throw new Error('Music unavailable');
    }),
  ]);
  return renderWeeklyReel(recap, music, videos, clips, async video => {
    const source = await metadata(video.drive_file_id);
    if (source.trashed || !source.mimeType?.startsWith('video/') ||
        (video.checksum && source.md5Checksum !== video.checksum)) throw new Error('Source changed');
    return fetchDriveFileMedia(drive, video.drive_file_id, maxAnalysisFileBytes());
  }, job.remix);
}

// The initial lease exceeds the job timeout. A delivery retry keeps the original
// file version. A fresh export replaces only an unreviewed draft.
async function claim(db: SupabaseClient, row: WeeklyJob) {
  const attempt = (row.attempts ?? 0) + (row.notice_only ? 0 : 1);
  const next_attempt_at = afterMinutes(row.notice_only ? 25 : Math.min(360, 25 * 2 ** (attempt - 1)));
  const revision = { attempts: attempt, source_hash: row.source_hash, recap_id: row.recap_id, next_attempt_at };
  const query = row.id ?
    db.from(drafts).update(row.notice_only ? { next_attempt_at } : { ...revision, status: 'rendering' })
      .eq('id', row.id).eq('status', row.status!).eq('attempts', row.attempts!)
      .is('reviewed_at', null).is('music_claim', null).is('music_media_id', null).lte('next_attempt_at', afterMinutes(0)) :
    db.from(drafts).insert({ ...revision, week_start: row.week_start });
  const { data, error } = await query.select('id').maybeSingle();
  if (error?.code === '23505') return null;
  if (error) throw error;
  return data && { id: data.id as string, attempt };
}

async function videosFor(db: SupabaseClient, job: WeeklyJob) {
  const { data, error } = await db.from('weekly_reel_videos').select('*')
    .eq('week_start', job.week_start).order('id');
  if (error) throw error;
  const videos = data as WeeklyVideo[];
  return videos.length > 0 && videos.length === job.video_keys.length &&
    videos.every((v, i) => v.media_type === 'video' && v.video_key === job.video_keys[i]) ? videos : null;
}

async function stillEligible(db: SupabaseClient, job: WeeklyJob) {
  const [week, current] = await Promise.all([
    db.from('weekly_reel_animations').select('week_start').eq('week_start', job.week_start)
      .eq('source_hash', job.source_hash).eq('recap_id', job.recap_id).maybeSingle(),
    videosFor(db, job),
  ]);
  if (week.error) throw week.error;
  return !!week.data && !!current;
}

export async function prepareWeeklyReel(
  db: SupabaseClient,
  compose: (job: WeeklyJob, videos: WeeklyVideo[], clips: WeeklyClip[]) => Promise<WeeklyCut> =
    (job, videos, clips) => composeFromDrive(db, job, videos, clips),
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
      const videos = await videosFor(db, job);
      if (!videos) return result;
      const ids = new Set(videos.map(v => v.id));
      const clips = await db.from('content_clips').select('content_asset_id,start_sec,end_sec,visual_summary')
        .eq('status', 'ready').in('content_asset_id', [...ids]).order('start_sec');
      if (clips.error) throw clips.error;
      step = 'compose';
      const cut = await compose(job, videos, clips.data as WeeklyClip[]);
      step = 'recheck';
      if (cut.photoCount !== 0 || !cut.videoCount || cut.videoCount !== cut.assetIds.length ||
          new Set(cut.assetIds).size !== cut.videoCount || cut.assetIds.some(asset => !ids.has(asset))) {
        throw new Error('Invalid video selection');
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
        status: 'ready', asset_ids: cut.assetIds, video_keys: job.video_keys,
        story_keys: null, reconstruct_stories: false, rendered_at: afterMinutes(0),
        video_count: cut.videoCount, photo_count: cut.photoCount,
        duration_seconds: Math.round(cut.seconds * 100) / 100, next_attempt_at: afterMinutes(15),
      }).eq('id', id).eq('status', 'rendering').eq('attempts', attempt).select('id').maybeSingle();
      if (saved.error) throw saved.error;
      if (!saved.data) {
        await bucket.remove([path]);
        return result;
      }
      result.rendered++;
      if (attempt > 1) {
        const previous = id + '-' + (attempt - 1);
        await bucket.remove([previous + '.mp4', previous + '-silent.mp4']);
      }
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
    const { video_count, duration_seconds } = review.data;
    const sent = await notify({
      title: 'France94 · Weekly Reel ready', weeklyReelId: id,
      message: 'S' + job.week_number + ' · ' + Math.round(duration_seconds) + 's · ' +
        video_count + (video_count === 1 ? ' video' : ' videos') + (job.filename.endsWith('_grid_motion_white.webm') ? ' · Grid + music' : ' · Classic + music') + '\nReview your private draft in Studio.',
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
