import { createHash } from 'node:crypto';

export const PREVIEW_BUCKET = 'asset-thumbnails';
export const PREVIEW_PREFIX = 'reel-preview/v1';

type PreviewSource = { id: string; mime_type: string; checksum?: string | null; drive_file_id: string };

// Keep this module safe to share with the web server. The URL must never
// contain a Drive ID or a filename, and a replacement needs a new object.
export function previewObjectPath(asset: PreviewSource): string | null {
  const mime = asset.mime_type?.split(';')[0]?.trim().toLowerCase();
  const ext = mime === 'video/mp4' || mime === 'video/quicktime' ? 'mp4'
    : mime === 'video/webm' ? 'webm'
    : mime === 'audio/wav' || mime === 'audio/x-wav' || mime === 'audio/wave' ? 'm4a' : null;
  if (!ext || !asset.drive_file_id?.trim() ||
      !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(asset.id)) return null;
  const source = asset.checksum?.trim() || asset.drive_file_id.trim();
  const version = createHash('sha256').update(source).digest('hex').slice(0, 16);
  return PREVIEW_PREFIX + '/' + asset.id.toLowerCase() + '-' + version + '.' + ext;
}
