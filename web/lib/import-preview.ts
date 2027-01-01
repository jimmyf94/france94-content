import { after } from 'next/server';
import { fetchDriveFileMedia } from '@fr94/drive-media-download';
import { ingestReelPreview } from '@fr94/ingest-reel-preview';
import { MAX_SOURCE_SECONDS, previewObjectPath } from '@fr94/reel-preview-path';
import { getDriveClient } from './google-drive-server';
import { getSupabaseServiceRole } from './supabase-server';
import { dispatchPreviewRepair } from './timeline-playback';

type ImportSource = Parameters<typeof ingestReelPreview>[1];
const quickBytes = 48 * 1024 * 1024;

async function readOriginal(id:string) {
  return fetchDriveFileMedia(await getDriveClient(), id, quickBytes, AbortSignal.timeout(15_000));
}
async function prepare(source:ImportSource,bytes:Buffer){
  return ingestReelPreview(getSupabaseServiceRole(), source, bytes, Infinity, 28_000);
}

// The last chunk alone is not a video. Reuse it only for single-request
// imports, otherwise download the verified object once, with a byte limit.
export async function prepareImportPreview(source:ImportSource, lastChunk:Buffer,
  services = { readOriginal, prepare, repair:dispatchPreviewRepair }) {
  if(!previewObjectPath(source) || !source.file_size || !source.duration_seconds || source.duration_seconds>MAX_SOURCE_SECONDS)return;
  if(source.file_size<=quickBytes && source.duration_seconds<=90){
    try{
      const bytes=lastChunk.length===source.file_size?lastChunk:await services.readOriginal(source.drive_file_id);
      const result=await services.prepare(source,bytes);
      if(result==='ready'||result==='cached')return;
    } catch { /* Let the worker recover a timeout or temporary provider failure. */ }
  }
  await services.repair();
}

export function queueImportPreview(source:ImportSource, lastChunk:Buffer) {
  if(!previewObjectPath(source))return;
  try {
    after(()=>prepareImportPreview(source,lastChunk));
  } catch {
    // Registration has committed. The repair worker can still pick it up.
    console.warn('[reel previews] could not schedule local preparation');
  }
}
