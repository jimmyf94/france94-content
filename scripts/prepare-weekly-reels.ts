import 'dotenv/config';
import { pathToFileURL } from 'node:url';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { fetchDriveFileMedia, maxAnalysisFileBytes } from './lib/drive-media-download.js';
import { getDriveClient } from './lib/google-drive-auth.js';
import type { WeeklyExcerpt, WeeklyMedia } from './lib/weekly-reel-plan.js';
import { renderWeeklyReel, type WeeklyCut } from './lib/weekly-reel-render.js';
import { sendPushover } from './notify-ingest.js';

export type WeeklyJob = {
  week_start: string; week_end: string; week_number: number; source_hash: string;
  parent_id: string; folder_id: string; filename: string; stack_id: string;
  id: string | null; attempts: number | null; status: 'rendering' | 'ready' | null; notice_only: boolean;
};

const drafts = 'weekly_reel_drafts';
const afterMinutes = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();

async function composeFromDrive(job: WeeklyJob, media: WeeklyMedia[], clips: WeeklyExcerpt[]) {
  const drive = await getDriveClient();
  const metadata = async (fileId: string) => (await drive.files.get({
    fileId, supportsAllDrives: true, fields: 'name,mimeType,parents,trashed,md5Checksum',
  })).data;
  const [folder, stack] = await Promise.all([metadata(job.folder_id), metadata(job.stack_id)]);
  if (folder.trashed || !folder.parents?.includes(job.parent_id) || stack.trashed ||
      !stack.parents?.includes(job.folder_id) || stack.name !== job.filename ||
      stack.mimeType !== 'video/webm') throw new Error('Missing weekly export');
  const bytes = await fetchDriveFileMedia(drive, job.stack_id, 20 * 1024 * 1024);
  return renderWeeklyReel(bytes, media, clips, async asset => {
    const source = await metadata(asset.drive_file_id);
    if (source.trashed || (asset.checksum && source.md5Checksum !== asset.checksum)) {
      throw new Error('Source changed');
    }
    return fetchDriveFileMedia(drive, asset.drive_file_id, maxAnalysisFileBytes());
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

async function sources(db: SupabaseClient, week: string) {
  const { data, error } = await db.from('weekly_reel_sources').select('*')
    .eq('week_start', week).eq('selectable', true)
    .order('quality_score', { ascending: false, nullsFirst: false }).order('id').limit(80);
  if (error) throw error;
  const media = data as WeeklyMedia[];
  const videos = media.filter(m => m.media_type === 'video').map(m => m.id);
  if (!videos.length) return { media, clips: [] };
  const clips = await db.from('content_clips').select('content_asset_id,start_sec,end_sec,visual_summary')
    .eq('status', 'ready').in('content_asset_id', videos).order('start_sec');
  if (clips.error) throw clips.error;
  return { media, clips: clips.data as WeeklyExcerpt[] };
}

async function stillEligible(db: SupabaseClient, job: WeeklyJob, media: WeeklyMedia[], ids: string[]) {
  const [week, current] = await Promise.all([
    db.from('weekly_reel_weeks').select('week_start').eq('week_start', job.week_start)
      .eq('source_hash', job.source_hash).eq('stack_id', job.stack_id).maybeSingle(),
    db.from('weekly_reel_sources').select('id,drive_file_id,checksum')
      .eq('week_start', job.week_start).eq('selectable', true).in('id', ids),
  ]);
  if (week.error || current.error) throw week.error || current.error;
  return week.data && current.data.length === ids.length && current.data.every(m =>
    media.some(a => a.id === m.id && a.drive_file_id === m.drive_file_id && a.checksum === m.checksum));
}

export async function prepareWeeklyReel(
  db: SupabaseClient,
  compose: (job: WeeklyJob, media: WeeklyMedia[], clips: WeeklyExcerpt[]) => Promise<WeeklyCut> = composeFromDrive,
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
      const { media, clips } = await sources(db, job.week_start);
      step = 'compose';
      const cut = await compose(job, media, clips);
      step = 'recheck';
      if (!await stillEligible(db, job, media, cut.assetIds)) return result;
      step = 'upload';
      const bucket = db.storage.from('weekly-reels');
      const path = id + '-' + attempt + '.mp4';
      const upload = await bucket.upload(path, cut.mp4, {
        contentType: 'video/mp4', upsert: false, cacheControl: '0',
      });
      if (upload.error) throw upload.error;
      step = 'save';
      const saved = await db.from(drafts).update({
        status: 'ready', asset_ids: cut.assetIds, rendered_at: afterMinutes(0),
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
    const label = (n: number, kind: string) => n + ' ' + kind + (n === 1 ? '' : 's');
    const sent = await notify({
      title: 'France94 · Weekly Reel ready', weeklyReelId: id,
      message: 'S' + job.week_number + ' · ' + Math.round(duration_seconds) + 's · ' +
        label(video_count, 'video') + ' · ' + label(photo_count, 'photo') + '\nReview your private draft in Studio.',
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
