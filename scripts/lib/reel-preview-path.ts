import { createHash } from 'node:crypto';
import { baseSequenceKey, type ReelTimeline } from './reel-timeline.js';

export const PREVIEW_BUCKET = 'asset-thumbnails';
export const PREVIEW_PREFIX = 'reel-preview/v1';
export const BASE_PREVIEW_PREFIX = 'reel-base/v1';
export { MAX_PREVIEW_SOURCE_SECONDS as MAX_SOURCE_SECONDS } from './reel-timeline.js';

type PreviewSource = { id: string; mime_type: string; checksum?: string | null; drive_file_id: string };

// Keep this module safe to share with the web server. The URL must never
// contain a Drive ID or a filename, and a replacement needs a new object.
export function previewObjectPath(asset: PreviewSource): string | null {
  const mime = asset.mime_type?.split(';')[0]?.trim().toLowerCase();
  const ext = ['video/mp4','video/quicktime','video/x-matroska','video/x-m4v','video/mpeg','video/x-msvideo'].includes(mime) ? 'mp4'
    : mime === 'video/webm' ? 'webm'
    : mime === 'audio/wav' || mime === 'audio/x-wav' || mime === 'audio/wave' ? 'm4a' : null;
  if (!ext || !asset.drive_file_id?.trim() ||
      !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(asset.id)) return null;
  const source = asset.checksum?.trim() || asset.drive_file_id.trim();
  const version = createHash('sha256').update(source).digest('hex').slice(0, 16);
  return PREVIEW_PREFIX + '/' + asset.id.toLowerCase() + '-' + version + '.' + ext;
}

// Only the ordered cut is baked into the base. Styling and overlay edits
// must reuse it, while retiming even a single frame must invalidate it.
export function basePreviewPath(timeline: ReelTimeline, paths: Record<string, string>): string | null {
  if (!baseSequenceKey(timeline)) return null;
  const cuts = [];
  for (const clip of timeline.clips) {
    const path = paths[clip.assetId];
    if (!path?.startsWith(PREVIEW_PREFIX + '/') || !path.endsWith('.mp4')) return null;
    cuts.push([path, clip.inFrame, clip.outFrame]);
  }
  const digest = createHash('sha256').update(JSON.stringify(cuts)).digest('hex');
  return BASE_PREVIEW_PREFIX + '/' + digest + '.mp4';
}
