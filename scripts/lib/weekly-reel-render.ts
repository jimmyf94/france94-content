import { execFile } from 'node:child_process';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import ffmpegStatic from 'ffmpeg-static';
import { probeVideo, withTempDir } from './video-preprocess.js';

const bin = process.env.FFMPEG_PATH?.trim() || (typeof ffmpegStatic === 'string' ? ffmpegStatic : 'ffmpeg');
const run = promisify(execFile);
const flags = ['-nostdin', '-y', '-loglevel', 'error', '-abort_on', 'empty_output_stream'];
// The default VP9 decoder drops WebM alpha, which would turn the entire final shot black.
const vp9 = ['-threads', '2', '-c:v', 'libvpx-vp9', '-protocol_whitelist', 'file'];
const fps = 30;
const sampleRate = 48000;
const maxBytes = 50 * 1024 * 1024;
const stillFrames = fps * 2.5;
// MP4 durations can be rounded to microseconds. Never lose a partial last frame.
const framesFor = (seconds: number) => Math.ceil((seconds - 0.000001) * fps);

async function stackLength(path: string) {
  const probe = await probeVideo(path);
  const duration = probe.durationSeconds ?? 0;
  if (probe.width !== 1080 || probe.height !== 1920 ||
      !Number.isFinite(duration) || duration < 1 || duration > 45) {
    throw new Error('Unexpected weekly animation dimensions or duration');
  }
  // Test decoded pixels instead of trusting a stream tag.
  const { stdout } = await run(bin, [...flags, ...vp9, '-i', path, '-frames:v', '1',
    '-vf', 'alphaextract,scale=108:192:flags=area', '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1'],
  { encoding: 'buffer', timeout: 20_000 });
  if (!stdout.some(v => v < 16) || !stdout.some(v => v > 100)) throw new Error('Missing transparent Stack artwork');
  return framesFor(duration);
}

export type WeeklyCut = {
  mp4: Buffer; seconds: number; assetIds: string[]; videoCount: number; photoCount: number;
};

export async function renderWeeklyReel<T extends { asset_id: string; media_type: 'video' | 'image' }>(
  stack: Buffer, stories: T[], download: (story: T) => Promise<Buffer>,
): Promise<WeeklyCut> {
  if (!stories.length) throw new Error('No Stories to assemble');
  return withTempDir('fr94-weekly-', async dir => {
    const stackPath = join(dir, 'stack.webm');
    const output = join(dir, 'weekly.mp4');
    await writeFile(stackPath, stack);
    const stackFrames = await stackLength(stackPath);
    const inputs: string[] = [];
    const filters: string[] = [];
    const cuts: string[] = [];
    let totalFrames = 0;
    let photoCount = 0;

    // One continuous AAC encode avoids a priming delay at each cut. Give every
    // shot an exact sample count, including clips with short or missing sound.
    function append(index: number, frames: number, hasAudio: boolean) {
      const samples = frames * (sampleRate / fps);
      const audio = hasAudio
        ? `[${index}:a:0]aresample=${sampleRate}:async=1:first_pts=0,apad`
        : `anullsrc=r=${sampleRate}:cl=stereo`;
      filters.push(`${audio},atrim=end_sample=${samples},aformat=sample_fmts=fltp:channel_layouts=stereo,asetpts=N/SR/TB[a${index}]`);
      cuts.push(`[v${index}][a${index}]`);
      totalFrames += frames;
    }

    for (const [i, story] of stories.entries()) {
      const still = story.media_type === 'image';
      const path = join(dir, 'story-' + i + (still ? '.jpg' : '.mp4'));
      await writeFile(path, await download(story));
      inputs.push('-threads', '1', '-protocol_whitelist', 'file');
      if (still) {
        photoCount++;
        inputs.push('-framerate', String(fps));
      }
      inputs.push('-i', path);
      const probe = still ? null : await probeVideo(path);
      const duration = probe?.durationSeconds ?? 0;
      if (!still && (!Number.isFinite(duration) || duration <= 0 || duration > 16)) {
        throw new Error('Invalid Story duration');
      }
      const frames = still ? stillFrames : framesFor(duration);
      if (frames < 1) throw new Error('No Story frames');
      // These frames already include their recap. Preserve the full image and
      // let FFmpeg apply any display rotation before the geometry check.
      filters.push(`[${i}:V:0]setpts=PTS-STARTPTS,fps=${fps}:round=up,format=yuv420p,setsar=1,` +
        `tpad=stop_mode=clone:stop=${frames - 1},trim=end_frame=${frames}[v${i}]`);
      append(i, frames, probe?.hasAudio ?? false);
    }

    // Respect the original variable timestamps, including the final totals hold.
    const last = stories.length;
    inputs.push(...vp9, '-i', stackPath);
    filters.push(
      `color=c=0x0c111a:s=1080x1920:r=${fps},trim=end_frame=${stackFrames}[navy]`,
      `[${last}:v:0]setpts=PTS-STARTPTS,format=yuva420p,fps=${fps}:round=up[stack]`,
      `[navy][stack]overlay=eof_action=repeat:format=yuv420,setsar=1[v${last}]`,
    );
    append(last, stackFrames, false);
    filters.push(
      `${cuts.join('')}concat=n=${cuts.length}:v=1:a=1[video][audio]`,
      `[video]setpts=N/(${fps}*TB)[outv]`,
      '[audio]asetpts=N/SR/TB[outa]',
    );

    const seconds = totalFrames / fps;
    // Reserve room for AAC, two seconds of encoder buffering and MP4 overhead.
    // The full week and its final Stack must fit even when several rides are long.
    const audioKbps = 160;
    const kbps = Math.min(12000, Math.floor(maxBytes * 8 * 0.97 / 1000 / (seconds + 2)) - audioKbps);
    if (kbps <= 0) throw new Error('Weekly Reel exceeds storage capacity');
    await run(bin, [
      ...flags, '-filter_complex_threads', '2', ...inputs,
      '-filter_complex', filters.join(';'), '-map', '[outv]', '-map', '[outa]',
      '-map_metadata', '-1', '-map_metadata:s', '-1', '-map_chapters', '-1',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-threads', '3', '-preset', 'veryfast',
      '-crf', '17', '-maxrate', kbps + 'k', '-bufsize', 2 * kbps + 'k',
      '-r', String(fps), '-g', '60', '-c:a', 'aac', '-b:a', audioKbps + 'k', '-ar', String(sampleRate), '-ac', '2',
      '-movflags', '+faststart', output,
    ], { timeout: 600_000 });
    const check = await probeVideo(output);
    if (!check.hasAudio || check.width !== 1080 || check.height !== 1920 ||
        Math.abs((check.durationSeconds ?? 0) - seconds) > 0.01 || (await stat(output)).size > maxBytes) {
      throw new Error('Incomplete weekly Reel');
    }
    return {
      mp4: await readFile(output), seconds, assetIds: stories.map(s => s.asset_id),
      videoCount: stories.length - photoCount, photoCount,
    };
  });
}
