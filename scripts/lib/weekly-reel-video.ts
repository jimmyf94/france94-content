import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import ffmpegStatic from 'ffmpeg-static';
import { probeVideo } from './video-preprocess.js';

type VideoShot = {
  path: string;
  outputPath: string;
  offset: number;
  frames: number;
  speed: number;
};

const run = promisify(execFile);
const fps = 30;
const padFrames = 2;

/** Source time is in seconds. The cut length is measured on the final 30 fps timeline. */
export async function renderVideoShot(input: VideoShot): Promise<void> {
  const { offset, frames, speed } = input;
  if (!Number.isSafeInteger(frames) || frames < 1 || frames > 45 * fps ||
      !Number.isFinite(offset) || offset < 0 ||
      !Number.isFinite(speed) || speed < 1 || speed > 1.7) {
    throw new Error('Invalid weekly shot timing');
  }
  const path = resolve(input.path);
  const output = resolve(input.outputPath);
  if (!input.path.trim() || !input.outputPath.trim() || path === output) throw new Error('Invalid shot paths');

  const source = await probeVideo(path);
  const streams = source.raw.streams as Array<{
    codec_type: string; disposition?: { attached_pic?: number }; duration?: string; nb_frames?: string;
    color_transfer?: string; color_space?: string; color_primaries?: string;
  }>;
  const video = streams.find(stream => stream.codec_type === 'video' && !stream.disposition?.attached_pic);
  const duration = Number(video?.duration ?? source.durationSeconds);
  const sourceSeconds = frames * speed / fps;
  if (!video || Number(video.nb_frames) === 1 || !Number.isFinite(duration) || duration <= offset ||
      offset + sourceSeconds > duration + padFrames * speed / fps + 0.000001) {
    throw new Error('Insufficient footage for weekly shot');
  }

  // Auto-rotation runs before these filters. Crop before converting HDR to
  // floating-point RGB so landscape 4K footage needs less working memory.
  const hdr = video.color_transfer === 'arib-std-b67' || video.color_transfer === 'smpte2084';
  const scale = hdr
    ? 'scale=1080:1920,zscale=t=linear:npl=100' +
      (video.color_primaries ? '' : ':pin=bt2020') + (video.color_space ? '' : ':min=bt2020nc') +
      ',format=gbrpf32le,zscale=p=bt709,tonemap=hable,zscale=t=bt709:m=bt709:r=tv'
    : 'scale=1080:1920:out_color_matrix=bt709:out_range=tv';
  // Retime on a microsecond clock before sampling. Source frame timebases are
  // often too coarse to represent a fractional speedup without rounding jumps.
  const filter = [
    'settb=AVTB', `setpts=(PTS-STARTPTS)/${speed}`, `fps=${fps}:eof_action=pass`,
    "crop='min(iw,ih*9/16/sar)':'min(ih,iw*sar*16/9)'", scale, 'format=yuv420p', 'setsar=1',
    `tpad=stop_mode=clone:stop=${padFrames}`,
  ].join(',');
  const bin = process.env.FFMPEG_PATH?.trim() || (typeof ffmpegStatic === 'string' ? ffmpegStatic : 'ffmpeg');
  await run(bin, [
    '-nostdin', '-y', '-loglevel', 'error', '-abort_on', 'empty_output_stream',
    '-filter_threads', '3', '-threads', '3', '-protocol_whitelist', 'file',
    '-ss', String(offset), '-t', String(sourceSeconds), '-i', path,
    '-map', '0:V:0', '-map_metadata', '-1', '-map_metadata:s', '-1', '-map_chapters', '-1', '-an',
    '-vf', filter, '-frames:v', String(frames), '-r', String(fps),
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '16', '-threads', '3', '-pix_fmt', 'yuv420p',
    '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709', '-color_range', 'tv',
    '-movflags', '+faststart', '-f', 'mp4', output,
  ], { timeout: 120_000 });

  // A damaged or truncated source must not silently shift the rest of the cuts.
  const result = await probeVideo(output);
  const [encoded] = result.raw.streams as Array<{ nb_frames?: string; avg_frame_rate?: string }>;
  if (Number(encoded?.nb_frames) !== frames || encoded.avg_frame_rate !== '30/1' ||
      result.width !== 1080 || result.height !== 1920 || result.hasAudio) {
    throw new Error('Incomplete weekly shot');
  }
}
