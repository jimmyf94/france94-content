import { Readable } from 'node:stream';
import type { NextRequest } from 'next/server';

import { getDriveClient } from '@/lib/google-drive-server';
import { escapeIlikePattern } from '@/lib/query-escape';
import { getSupabaseServiceRole } from '@/lib/supabase-server';
import { asTimelineAsset, TIMELINE_ASSET_COLUMNS, TimelineError } from '@/lib/timeline-assets';
import { encodeTimelineAudio, MAX_AUDIO_BYTES } from '@/lib/timeline-audio';
import { loadTimelineReel, timelineFailure, timelineLock } from '@/lib/timeline-server';
import { playbackForRows, withDeadline, type PlaybackRow } from '@/lib/timeline-playback';
import { reelResponse, reviewAccess, type ReelContext } from '@/lib/weekly-reels-server';

export const runtime = 'nodejs';
export const maxDuration = 60;

// No fan-out to Drive for thumbnails. The browser requests only visible posters.
export async function GET(req: NextRequest, { params }: ReelContext) {
  const { id } = await params;
  const denied = await reviewAccess(req, id === 'new' ? undefined : id);
  if (denied) return denied;
  const sp = req.nextUrl.searchParams;
  const previews = sp.get('previews') === '1';
  const type = sp.get('type') || '';
  const offset = Number(sp.get('offset') || 0);
  const limit = 24;
  if (!['', 'video', 'image', 'audio'].includes(type) || !Number.isSafeInteger(offset) || offset < 0) {
    return reelResponse({ error: 'Invalid media search.' }, 400);
  }
  try {
    const db = getSupabaseServiceRole();
    if (id !== 'new') await loadTimelineReel(db, id);
    const columns = previews ? TIMELINE_ASSET_COLUMNS + ',checksum,thumbnail_path' : TIMELINE_ASSET_COLUMNS;
    let query = db.from('content_assets').select(columns)
      .eq('status', 'processed').not('drive_file_id', 'is', null)
      .or('hard_locked.is.null,hard_locked.eq.false')
      .or('candidate_eligibility.is.null,candidate_eligibility.in.(eligible,manual_only)')
      .or('usage_status.is.null,usage_status.not.in.(archived,hard_locked)')
      .order('processed_at', { ascending: false, nullsFirst: false })
      .order('id', { ascending: false })
      .range(offset, offset + limit);
    if (type) query = query.eq('media_type', type);
    else query = query.in('media_type', ['video', 'image']);
    if (type !== 'image') query = query.or('media_type.eq.image,duration_seconds.gt.0');
    const search = sp.get('q')?.slice(0, 100).replace(/[^\p{L}\p{N}_. -]/gu, ' ').trim();
    if (search) {
      const pattern = '%' + escapeIlikePattern(search) + '%';
      query = query.or(['original_filename', 'current_filename', 'final_filename', 'visual_summary', 'semantic_summary', 'geo_label']
        .map(key => key + '.ilike.' + pattern).join(','));
    }
    const { data, error } = await query;
    if (error) throw error;
    const rows = (data ?? []) as unknown as (Record<string, unknown> & PlaybackRow)[];
    const eligible = rows.slice(0, limit).flatMap(row => {
      const item = asTimelineAsset(row);
      return item ? [{ row, item }] : [];
    });
    const assets = previews
      ? await withDeadline(playbackForRows(db, eligible.map(entry => entry.row)), undefined)
      : undefined;
    return reelResponse({
      items: eligible.map(entry => entry.item),
      assets,
      next_offset: rows.length > limit ? offset + limit : null,
    });
  } catch (e) { return timelineFailure(e); }
}

export async function POST(req: NextRequest, { params }: ReelContext) {
  const { id } = await params;
  const denied = await reviewAccess(req, id);
  if (denied) return denied;
  if (req.headers.get('origin') !== req.nextUrl.origin ||
      !req.headers.get('content-type')?.startsWith('multipart/form-data')) {
    return reelResponse({ error: 'Upload audio using Studio.' }, 403);
  }
  if (Number(req.headers.get('content-length')) > MAX_AUDIO_BYTES + 65536) {
    return reelResponse({ error: 'Choose audio up to 4 MiB.' }, 413);
  }
  try {
    const db = getSupabaseServiceRole();
    const reason = timelineLock(await loadTimelineReel(db, id));
    if (reason) throw new TimelineError(reason, 409);
    const folder = process.env.GOOGLE_DRIVE_PROCESSED_RAW_FOLDER_ID?.trim();
    if (!folder) throw new TimelineError('The processed media folder is not configured.', 503);
    const body = await req.formData().catch(() => null);
    const file = body?.get('file');
    if (!file || typeof file === 'string' || !file.size || file.size > MAX_AUDIO_BYTES) {
      throw new TimelineError('Choose an MP3, M4A or WAV file up to 4 MiB.');
    }
    const track = await encodeTimelineAudio(file.name, Buffer.from(await file.arrayBuffer())).catch(() => {
      throw new TimelineError('Couldn’t read this audio. Choose MP3, M4A or WAV up to ten minutes.', 422);
    });
    const drive = await getDriveClient();
    const mimeType = 'audio/mp4';
    const { data: uploaded } = await drive.files.create({
      requestBody: { name: track.name, parents: [folder], mimeType },
      media: { mimeType, body: Readable.from([track.bytes]) },
      fields: 'id,webViewLink,md5Checksum', supportsAllDrives: true,
    });
    if (!uploaded.id) throw new TimelineError('Audio storage did not return a file ID.', 502);
    const { data, error } = await db.from('content_assets').insert({
      drive_file_id: uploaded.id, drive_parent_folder_id: folder, processed_drive_folder_id: folder,
      drive_web_view_link: uploaded.webViewLink, checksum: uploaded.md5Checksum,
      original_filename: file.name.slice(0, 240), current_filename: track.name, final_filename: track.name,
      source: 'google_drive', status: 'processed', candidate_eligibility: 'manual_only',
      processed_at: new Date().toISOString(), analysis_status: 'complete',
      media_type: 'audio', mime_type: mimeType, file_extension: 'm4a',
      file_size: track.bytes.byteLength, duration_seconds: track.frames / 30,
      visual_summary: 'Studio audio', metadata_raw: { source: 'timeline_audio', candidate_id: id },
    }).select(TIMELINE_ASSET_COLUMNS).single();
    if (error || !data) {
      // Only trash this new upload if a failed insert left no record behind.
      const current = await db.from('content_assets').select('id').eq('drive_file_id', uploaded.id).maybeSingle();
      if (!current.error && !current.data) {
        await drive.files.update({ fileId: uploaded.id, supportsAllDrives: true, requestBody: { trashed: true } });
      }
      throw error ?? new Error('Missing audio asset');
    }
    const item = asTimelineAsset(data as unknown as Record<string, unknown>);
    if (!item) throw new TimelineError('The new track could not be opened.', 500);
    return reelResponse({ item }, 201);
  } catch (e) { return timelineFailure(e); }
}
