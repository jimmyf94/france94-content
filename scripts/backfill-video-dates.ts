/**
 * Audit existing Drive names against camera metadata without calling Gemini.
 * Run with "npx tsx scripts/backfill-video-dates.ts" and add --apply to write.
 * Rerunning can finish a DB update interrupted after a successful Drive rename.
 */
import 'dotenv/config';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { getSupabaseClient } from './analyze-content-assets.js';
import { getDriveClient, listDriveFiles } from './ingest-drive-content.js';
import { fetchDriveFileMedia, maxAnalysisFileBytes } from './lib/drive-media-download.js';
import { probeVideo, type videoDates, withTempDir } from './lib/video-preprocess.js';
import { filenameDate } from './process-analyzed-assets.js';

type Video = {
  capture_time: string | null;
  final_filename: string;
  metadata_raw: Record<string, unknown> | null;
};

export function cameraCorrection(row: Video, dates: ReturnType<typeof videoDates>) {
  const { quickTimeCreationDate, captureTime, headerTime } = dates;
  if (!quickTimeCreationDate || !captureTime) return null;
  // Do not replace manual corrections or unrelated naming schemes.
  const stored = row.capture_time && new Date(row.capture_time).toISOString();
  if (stored && stored !== headerTime && stored !== captureTime) return null;
  if (!/^(?:\d{4}-\d{2}-\d{2}|undated)_/.test(row.final_filename)) return null;
  const fields = {
    capture_time: captureTime,
    metadata_raw: { ...row.metadata_raw, quickTimeCreationDate },
  };
  const name = filenameDate(fields) + row.final_filename.slice(row.final_filename.indexOf('_'));
  if (name === row.final_filename && stored === captureTime &&
      row.metadata_raw?.quickTimeCreationDate === quickTimeCreationDate) return null;
  return { ...fields, current_filename: name, final_filename: name, renamed_filename: name };
}

async function run(apply: boolean) {
  const folder = process.env.GOOGLE_DRIVE_PROCESSED_RAW_FOLDER_ID?.trim();
  if (!folder) throw new Error('Missing processed folder');
  const db = getSupabaseClient();
  const drive = await getDriveClient();
  const files = await listDriveFiles(drive, folder);
  const byId = new Map(files.map(f => [f.id, f]));
  const names = new Set(files.map(f => f.name));
  const stats = { checked: 0, missing: 0, noCameraDate: 0, unchanged: 0, corrected: 0, renamed: 0, conflicts: 0, errors: 0 };
  const query = () => db.from('content_assets')
    .select('id,drive_file_id,checksum,current_filename,final_filename,capture_time,metadata_raw,updated_at')
    .eq('processed_drive_folder_id', folder).eq('drive_parent_folder_id', folder)
    .eq('media_type', 'video').not('final_filename', 'is', null)
    .order('imported_at', { ascending: false }).order('id');
  for (let offset = 0; ; offset += 100) {
    const { data: rows, error } = await query().range(offset, offset + 99);
    if (error) throw error;
    if (!rows?.length) break;
    for (const row of rows) {
      const fileId = row.drive_file_id;
      const file = byId.get(fileId);
      if (!file) { stats.missing++; continue; }
      if (!row.checksum || file.md5Checksum !== row.checksum || row.current_filename !== row.final_filename) {
        stats.conflicts++;
        continue;
      }
      try {
        const dates = await withTempDir('f94-date-', async dir => {
          const bytes = await fetchDriveFileMedia(drive, fileId, maxAnalysisFileBytes());
          if (createHash('md5').update(bytes).digest('hex') !== row.checksum) throw Error('Media changed');
          const input = path.join(dir, 'input.mov');
          await writeFile(input, bytes);
          return probeVideo(input);
        });
        stats.checked++;
        if (!dates.quickTimeCreationDate) { stats.noCameraDate++; continue; }
        const patch = cameraCorrection(row, dates);
        if (!patch) { stats.unchanged++; continue; }
        const name = patch.final_filename;
        const params = { fileId, supportsAllDrives: true, fields: 'id,name,parents,trashed,md5Checksum' };
        const { data: live } = await drive.files.get(params);
        if (live.trashed || !live.parents?.includes(folder) || live.md5Checksum !== row.checksum ||
            (live.name !== row.final_filename && live.name !== name) ||
            (live.name !== name && names.has(name))) {
          stats.conflicts++;
          continue;
        }
        if (!apply) console.log('Would update', row.final_filename, '→', name);
        if (live.name !== name) {
          if (apply) {
            const { data } = await drive.files.update({ ...params, requestBody: { name } });
            if (data.name !== name || data.md5Checksum !== row.checksum || !data.parents?.includes(folder)) {
              throw Error('Drive confirmation failed');
            }
          }
          names.add(name);
          stats.renamed++;
        }
        if (apply) {
          const { error: saveError } = await db.from('content_assets')
            .update({ ...patch, updated_at: new Date().toISOString() })
            .eq('id', row.id).eq('drive_file_id', fileId).eq('checksum', row.checksum)
            .eq('final_filename', row.final_filename).eq('updated_at', row.updated_at)
            .select('id').single();
          if (saveError) throw saveError;
        }
        stats.corrected++;
      } catch (e) {
        stats.errors++;
        if (!process.env.GITHUB_ACTIONS) console.error(row.id, e instanceof Error ? e.message : 'Backfill failed');
      }
    }
    if (rows.length < 100) break;
  }
  console.log('Date audit', JSON.stringify(stats));
  if (stats.errors || stats.conflicts) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  run(process.argv.includes('--apply')).catch(() => {
    console.error('Could not complete the video date audit');
    process.exitCode = 1;
  });
}
