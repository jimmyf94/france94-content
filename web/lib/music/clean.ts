import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { SupabaseClient } from '@supabase/supabase-js';
import ffmpegStatic from 'ffmpeg-static';

import { validReelId } from '../weekly-reels';
import { MusicError } from './types';

const limit = 50 * 1024 * 1024; // weekly-reels bucket limit
const run = promisify(execFile);

async function removeSound(source: Blob) {
  const dir = await mkdtemp(join(tmpdir(), 'f94-clean-'));
  try {
    const input = join(dir, 'source.mp4');
    const output = join(dir, 'silent.mp4');
    await writeFile(input, new Uint8Array(await source.arrayBuffer()));
    await run(process.env.FFMPEG_PATH?.trim() || ffmpegStatic || 'ffmpeg', [
      '-nostdin', '-loglevel', 'error', '-xerror', '-abort_on', 'empty_output_stream',
      '-protocol_whitelist', 'file', '-f', 'mov', '-i', input,
      '-map', '0:V:0', '-c:v', 'copy', '-an', '-sn', '-dn',
      '-map_metadata', '-1', '-map_metadata:s', '-1', '-map_chapters', '-1',
      '-movflags', '+faststart', output,
    ], { timeout: 15_000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 });
    const { size } = await stat(output);
    if (!size || size > limit) throw new Error('Invalid silent MP4 size');
    return await readFile(output);
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
}

// The caller checks the live review before rendering and again before signing.
// Only an object key leaves this helper. The original draft remains untouched.
export async function cleanReel(db: SupabaseClient, id: string, attempts: number): Promise<string> {
  if (!validReelId(id) || !Number.isSafeInteger(attempts) || attempts < 1) {
    throw new MusicError('invalid', 'Invalid Reel revision.');
  }
  const version = `${id}-${attempts}`;
  const path = version + '-silent.mp4';
  const bucket = db.storage.from('weekly-reels');
  try {
    if ((await bucket.exists(path)).data) return path;
    const { data, error } = await bucket.download(version + '.mp4', {}, {
      cache: 'no-store', signal: AbortSignal.timeout(25_000),
    });
    if (error || !data?.size || data.size > limit) throw new Error('Invalid weekly MP4');
    const upload = await bucket.upload(path, await removeSound(data), {
      upsert: false, contentType: 'video/mp4', cacheControl: '0',
    });
    // Two requests can race to create the same immutable rendition.
    if (upload.error && !(await bucket.exists(path)).data) throw upload.error;
    return path;
  } catch {
    throw new MusicError('unavailable', 'Could not prepare the silent Reel. Try again.');
  }
}
