import fs from 'node:fs';
import path from 'node:path';

import type { drive_v3 } from 'googleapis';

import { extractPosterFrame, withTempDir } from './video-preprocess.js';

function envInt(name: string, defaultValue: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return defaultValue;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 1) return defaultValue;
  return n;
}

function maxPosterDownloadBytes(): number {
  const mb = envInt('MAX_REVIEW_POSTER_FILE_SIZE_MB', 200);
  return mb * 1024 * 1024;
}

function extensionFromMime(mimeType: string | null | undefined, name: string): string {
  const m = (mimeType ?? '').toLowerCase();
  if (m.includes('quicktime')) return 'mov';
  if (m.includes('mp4')) return 'mp4';
  if (m.includes('webm')) return 'webm';
  const dot = name.lastIndexOf('.');
  if (dot > 0 && /^[a-z0-9]{1,10}$/i.test(name.slice(dot + 1))) return name.slice(dot + 1).toLowerCase();
  return 'mp4';
}

// Avoid a full video fetch for a tiny poster, including while Drive is
// processing a new upload. Bound streamed bytes even if Range is ignored.
async function posterRange(drive: drive_v3.Drive, fileId: string, start: number, length: number) {
  const end = start + length - 1;
  const response = await drive.files.get(
    { fileId, alt: 'media', supportsAllDrives: true },
    { responseType: 'stream', headers: { Range: 'bytes=' + start + '-' + end }, timeout: 10000 },
  );
  const stream = response.data;
  const headers = response.headers;
  const range = 'get' in headers && typeof headers.get === 'function'
    ? headers.get('content-range') : headers['content-range' as keyof typeof headers];
  const match = typeof range === 'string' && /^bytes (\d+)-(\d+)\/(\d+)$/.exec(range);
  const chunks: Buffer[] = [];
  let received = 0;
  try {
    for await (const chunk of stream) {
      received += chunk.length;
      if (received > length) return null;
      chunks.push(Buffer.from(chunk));
    }
  } finally { stream.destroy(); }
  if (!received) return null;
  if (response.status === 200 && start === 0) return { data: Buffer.concat(chunks), size: received };
  if (response.status !== 206 || !match || Number(match[1]) !== start ||
      Number(match[2]) !== start + received - 1) return null;
  const size = Number(match[3]);
  if (!Number.isSafeInteger(size) || size < start + received || size > 2 ** 31) return null;
  return { data: Buffer.concat(chunks), size };
}

/** Limit poster extraction to 1–2 MiB of video data and 1 MiB of trailing
 * index data. A sparse local file keeps MOV offsets valid without downloading
 * or allocating the middle of a large recording. */
export async function extractDriveVideoPosterJpeg(
  drive: drive_v3.Drive,
  fileId: string,
  params?: { mimeType?: string | null; name?: string | null; maxWidth?: number },
): Promise<Buffer | null> {
  const id = fileId.trim();
  if (!id) return null;

  const maxWidth = params?.maxWidth ?? 800;
  const name = params?.name?.trim() || 'video.mp4';
  const ext = extensionFromMime(params?.mimeType, name);

  try {
    const mb = 1024 * 1024;
    const budget = maxPosterDownloadBytes();
    const prefix = await posterRange(drive, id, 0, Math.min(ext === 'mov' ? 2 * mb : mb, budget));
    if (!prefix) return null;
    return await withTempDir('fr94-poster-', async (dir) => {
      const inputPath = path.join(dir, `input.${ext}`);
      fs.writeFileSync(inputPath, prefix.data);

      async function firstFrame() {
        const framePath = await extractPosterFrame(inputPath, 0, dir, maxWidth);
        if (!framePath || !fs.existsSync(framePath)) return null;
        const jpeg = fs.readFileSync(framePath);
        return jpeg.length ? jpeg : null;
      }

      const needsIndex = (ext === 'mp4' || ext === 'mov') && prefix.size > prefix.data.length &&
        !prefix.data.includes('moov');
      const result = needsIndex ? null : await firstFrame();
      const tailLength = Math.min(mb, budget - prefix.data.length, prefix.size - prefix.data.length);
      if (result || tailLength <= 0) return result;
      // Some MOV/MP4 files place their sample table after the media.
      const offset = prefix.size - tailLength;
      const tail = await posterRange(drive, id, offset, tailLength);
      if (!tail || tail.size !== prefix.size || tail.data.length !== tailLength) return null;
      const fd = fs.openSync(inputPath, 'r+');
      try { fs.writeSync(fd, tail.data, 0, tailLength, offset); }
      finally { fs.closeSync(fd); }
      return firstFrame();
    });
  } catch {
    return null;
  }
}
