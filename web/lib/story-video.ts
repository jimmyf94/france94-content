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

// These are our own fast-start, unfragmented MP4s, capped at 30 MiB.
// Read the video sample count directly. FFmpeg's progress output for a
// stream copy varies by binary, and audio length can exceed picture length.
function boxes(bytes: Buffer, type: string) {
  const found: Buffer[] = [];
  for (let cursor = 0; cursor + 8 <= bytes.length;) {
    const size = bytes.readUInt32BE(cursor);
    if (size < 8 || size > bytes.length - cursor) throw new Error('Invalid MP4 box');
    if (bytes.toString('ascii', cursor + 4, cursor + 8) === type) {
      found.push(bytes.subarray(cursor + 8, cursor + size));
    }
    cursor += size;
  }
  return found;
}

function inspect(bytes: Buffer) {
  const [moov] = boxes(bytes, 'moov');
  const [mdat] = boxes(bytes, 'mdat');
  if (!moov || !mdat?.length) throw new Error('Missing media');
  const tracks = boxes(moov, 'trak');
  const picture = tracks.flatMap(t => boxes(t, 'mdia')).find(m =>
    boxes(m, 'hdlr')[0]?.toString('ascii', 8, 12) === 'vide');
  if (!picture) throw new Error('No picture');
  const frames = ['minf', 'stbl', 'stsz'].reduce((b, type) => boxes(b, type)[0], picture).readUInt32BE(8);
  if (!frames || frames > 450) throw new Error('Invalid Studio video length');
  return { frames, ready: moov.byteOffset < mdat.byteOffset && !tracks.some(t => boxes(t, 'edts').length) };
}

type Step = 'cache' | 'download' | 'inspect' | 'encode' | 'verify' | 'upload';
export class StoryVideoError extends Error {
  constructor(readonly step: Step) { super('Could not prepare Story video for Instagram'); }
}

async function normalize(bytes: Buffer) {
  const { frames, ready } = inspect(bytes);
  const short = frames < 90;
  if (!short && ready) return null;
  const dir = await mkdtemp(join(tmpdir(), 'f94-story-'));
  try {
    const input = join(dir, 'source.mp4');
    const output = join(dir, 'instagram.mp4');
    await writeFile(input, bytes);
    const ffmpeg = process.env.FFMPEG_PATH?.trim() || ffmpegStatic || 'ffmpeg';
    await run(ffmpeg, [
      '-nostdin', '-loglevel', 'error', '-xerror', '-protocol_whitelist', 'file', '-f', 'mov',
      '-i', input, '-map', '0:V:0', '-sn', '-dn',
      '-map_metadata', '-1', '-map_metadata:s', '-1', '-map_chapters', '-1',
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
    if (!size || size > limit) throw new StoryVideoError('verify');
    const result = await readFile(output);
    const video = inspect(result);
    if (!video.ready || video.frames !== Math.max(frames, 90)) throw new StoryVideoError('verify');
    return result;
  } catch (e) {
    throw e instanceof StoryVideoError ? e : new StoryVideoError('encode');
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
  let step: Step = 'cache';
  try {
    if ((await bucket.exists(path)).data) return path;
    step = 'download';
    const { data, error } = await bucket.download(original, {}, { cache: 'no-store', signal: AbortSignal.timeout(20_000) });
    if (error || !data?.size || data.size > limit) throw new Error();
    step = 'inspect';
    const video = await normalize(Buffer.from(await data.arrayBuffer()));
    if (!video) return original;
    step = 'upload';
    const upload = await bucket.upload(path, video, { upsert: false, contentType: 'video/mp4', cacheControl: '0' });
    if (upload.error && !(await bucket.exists(path)).data) throw upload.error;
    return path;
  } catch (e) {
    throw e instanceof StoryVideoError ? e : new StoryVideoError(step);
  }
}
