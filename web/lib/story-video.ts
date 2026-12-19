import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { SupabaseClient } from '@supabase/supabase-js';
import ffmpegStatic from 'ffmpeg-static';

import { isStoryId } from './strava-stories';

const limit = 30 * 1024 * 1024;
const run = promisify(execFile);

// Both generations of the Studio renderer export 30 fps. Count picture
// packets without decoding them so longer audio cannot hide a short video.
async function normalize(bytes: Buffer) {
  const dir = await mkdtemp(join(tmpdir(), 'f94-story-'));
  try {
    const input = join(dir, 'source.mp4');
    const output = join(dir, 'instagram.mp4');
    await writeFile(input, bytes);
    const ffmpeg = process.env.FFMPEG_PATH?.trim() || ffmpegStatic || 'ffmpeg';
    const flags = [
      '-nostdin', '-loglevel', 'error', '-xerror', '-abort_on', 'empty_output_stream',
      '-nostats', '-progress', 'pipe:1', '-protocol_whitelist', 'file', '-f', 'mov',
      '-i', input, '-map', '0:V:0', '-sn', '-dn',
    ];
    const count = (log: string) => Number(Array.from(log.matchAll(/^frame=(\d+)/gm)).at(-1)?.[1]);
    const check = await run(ffmpeg, [...flags, '-c:v', 'copy', '-f', 'null', '-'],
      { timeout: 5000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 });
    const frames = count(check.stdout);
    if (!(frames > 0 && frames <= 450)) throw new Error('Invalid Studio video length');
    const short = frames < 90;
    // The old renderer emitted edit lists and 160k AAC. The new one already
    // renders without edit lists and uses 128k AAC. Leave its bytes alone.
    const mdat = bytes.indexOf('mdat');
    const moov = bytes.indexOf('moov');
    if (!short && moov > 0 && moov < mdat && !bytes.subarray(moov, mdat).includes('elst')) return null;

    const result = await run(ffmpeg, [
      ...flags, '-map_metadata', '-1', '-map_metadata:s', '-1', '-map_chapters', '-1',
      ...(short ? [
        '-vf', 'fps=30:start_time=0,tpad=stop_mode=clone:stop=90,trim=end_frame=90',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'veryfast', '-crf', '18',
        '-g', '60', '-bf', '0', '-x264-params', 'open-gop=0', '-maxrate', '12M', '-bufsize', '18M',
        '-af', 'apad', '-t', '3',
      ] : ['-c:v', 'copy']),
      '-map', '0:a:0?', '-c:a', 'aac', '-b:a', '128k', '-ar', '48000', '-ac', '2',
      '-use_editlist', '0', '-movflags', '+faststart', output,
    ], { timeout: 20_000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 });
    const { size } = await stat(output);
    if (!size || size > limit || count(result.stdout) !== Math.max(frames, 90)) throw new Error('Incomplete Story');
    return await readFile(output);
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
}

// Never replace the draft or return a signed URL. The publisher locks the
// exact revision and checks the live review again before posting.
export async function storyVideoPath(db: SupabaseClient, id: string, attempts: number): Promise<string> {
  if (!isStoryId(id) || !Number.isSafeInteger(attempts) || attempts < 1) throw new Error('Invalid Story revision');
  const original = id + '.mp4';
  const path = 'instagram/' + id + '-' + attempts + '.mp4';
  const bucket = db.storage.from('strava-stories');
  try {
    if ((await bucket.exists(path)).data) return path;
    const { data, error } = await bucket.download(original, {}, { cache: 'no-store', signal: AbortSignal.timeout(20_000) });
    if (error || !data?.size || data.size > limit) throw new Error();
    const video = await normalize(Buffer.from(await data.arrayBuffer()));
    if (!video) return original;
    const upload = await bucket.upload(path, video, { upsert: false, contentType: 'video/mp4', cacheControl: '0' });
    if (upload.error && !(await bucket.exists(path)).data) throw upload.error;
    return path;
  } catch {
    throw new Error('Could not prepare Story video for Instagram');
  }
}
