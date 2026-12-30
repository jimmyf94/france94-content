export const REEL_IMPORT_MAX_BYTES = 300 * 1024 * 1024;
// Drive accepts multiples of 256 KiB. Keep requests below the hosting limit.
export const REEL_IMPORT_CHUNK = 3 * 1024 * 1024;
export const REEL_IMPORT_MAX_FRAMES = 4 * 60 * 60 * 30;

const formats = new Map([
  ['mp4', 'video/mp4'], ['mov', 'video/quicktime'], ['webm', 'video/webm'],
  ['jpg', 'image/jpeg'], ['jpeg', 'image/jpeg'], ['png', 'image/png'],
  ['webp', 'image/webp'], ['avif', 'image/avif'],
  ['mp3', 'audio/mpeg'], ['m4a', 'audio/mp4'], ['wav', 'audio/wav'],
]);
export const REEL_IMPORT_ACCEPT = [...formats.keys()].map(ext => '.' + ext).join(',');

export function reelImportFormat(name: string) {
  const ext = name.match(/\.([a-z0-9]+)$/i)?.[1].toLowerCase();
  const mimeType = ext && formats.get(ext);
  if (!ext || !mimeType) throw new Error('Choose MP4, MOV, WebM, JPG, PNG, WebP, AVIF, MP3, M4A or WAV.');
  const kind = mimeType.startsWith('video/') ? 'video' : mimeType.startsWith('audio/') ? 'audio' : 'image';
  return { ext, mimeType, kind } as const;
}

export type ImportMetadata = {
  name: string;
  size: number;
  frames: number | null;
};

export type ImportProgress = { ticket: string; offset: number };
