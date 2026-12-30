import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { promisify } from 'node:util';
import ffmpegStatic from 'ffmpeg-static';

const run = promisify(execFile);
export const MAX_AUDIO_BYTES = 4 * 1024 * 1024;
const formats = new Map([['.mp3', 'mp3'], ['.m4a', 'mov'], ['.wav', 'wav']]);

// Only return a fresh audio-only stream. An upload can contain artwork, a video
// stream, private metadata or an incorrect media type.
export async function encodeTimelineAudio(filename: string, input: Buffer) {
  const format = formats.get(extname(filename).toLowerCase());
  if (!format || !input.byteLength || input.byteLength > MAX_AUDIO_BYTES) {
    throw new Error('Choose MP3, M4A or WAV audio up to 4 MiB.');
  }
  const dir = await mkdtemp(join(tmpdir(), 'f94-reel-audio-'));
  const source = join(dir, 'input');
  const output = join(dir, 'audio.m4a');
  try {
    await writeFile(source, input);
    const { stdout } = await run(process.env.FFMPEG_PATH?.trim() || ffmpegStatic || 'ffmpeg', [
      '-nostdin', '-v', 'error', '-xerror', '-threads', '1', '-protocol_whitelist', 'file',
      '-f', format, '-i', source, '-map', '0:a:0', '-vn', '-map_metadata', '-1', '-map_chapters', '-1',
      '-ar', '48000', '-ac', '2', '-t', '601', '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart',
      '-progress', 'pipe:1', output,
    ], { timeout: 24000, killSignal: 'SIGKILL', maxBuffer: 128 * 1024 });
    const us = [...stdout.matchAll(/^out_time_us=(\d+)$/gm)].at(-1)?.[1];
    const frames = Math.round(Number(us) * 30 / 1e6);
    if (!Number.isSafeInteger(frames) || frames < 1 || frames > 18000) {
      throw new Error('Audio must be between one frame and ten minutes.');
    }
    const base = filename.replace(/\.[^.]+$/, '').replace(/[^\p{L}\p{N}_. -]/gu, '_').trim().slice(0, 100);
    return { name: (base || 'Reel audio') + '.m4a', frames, bytes: await readFile(output) };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
