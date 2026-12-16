export function inferMediaType(mimeType: string | null | undefined): string {
  const m = mimeType ?? '';
  if (m.startsWith('image/')) return 'image';
  if (m.startsWith('video/')) return 'video';
  if (m.startsWith('audio/')) return 'audio';
  if (m.startsWith('text/') || m === 'application/pdf') return 'text';
  return 'other';
}

export function fileExtension(filename: string): string | null {
  const i = filename.lastIndexOf('.');
  if (i <= 0 || i === filename.length - 1) return null;
  return filename.slice(i + 1).toLowerCase();
}

export type HeicOriginalFormat = 'heic' | 'heif';

export function inferHeicFormat(mimeType: string | null | undefined, ext: string | null): HeicOriginalFormat | null {
  const e = ext?.toLowerCase() ?? '';
  if (e === 'heic') return 'heic';
  if (e === 'heif') return 'heif';
  const m = (mimeType ?? '').toLowerCase().trim();
  if (m === 'image/heic') return 'heic';
  if (m === 'image/heif') return 'heif';
  return null;
}

export function isIngestMedia(file: { name?: string | null; mimeType?: string | null }): boolean {
  return ['image', 'video', 'audio'].includes(inferMediaType(file.mimeType)) ||
    inferHeicFormat(file.mimeType, fileExtension(file.name ?? '')) != null;
}
