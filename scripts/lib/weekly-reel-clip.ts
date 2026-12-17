import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import ffmpegStatic from 'ffmpeg-static';
import sharp from 'sharp';
import { heicBufferToJpeg } from './heic-normalize.js';
import { probeVideo, withTempDir } from './video-preprocess.js';

type Clip = {
  path: string;
  mediaType: 'image' | 'video';
  outputPath: string;
  frames: number;
  offset: number;
  reverseZoom: boolean;
};

const fps = 30;
const run = promisify(execFile);

// Move a centered window by fractional pixels. Integer crop coordinates on a
// slow zoom make thin edges (pool lanes, glasses, spokes) visibly jump.
function photoMotion(frames: number, reverse: boolean) {
  // The perspective filter counts output frames from one.
  const progress = `(on-1)/${Math.max(frames - 1, 1)}`;
  const zoom = `(1+0.06*(${reverse ? '1-' : ''}${progress}))`;
  const inset = `(0.5-0.5/${zoom})`;
  const corners = [0, 1, 2, 3].map(i =>
    `x${i}=W*(${i % 2 ? '1-' : ''}${inset}):y${i}=H*(${i >= 2 ? '1-' : ''}${inset})`);
  return 'perspective=eval=frame:interpolation=cubic:' + corners.join(':');
}

async function photoSource(input: Clip, dir: string) {
  const file = join(dir, 'frame.png');
  let photo = sharp(input.path);
  const meta = await photo.metadata();
  if (meta.format === 'heif' && meta.compression === 'hevc') {
    photo = sharp(await heicBufferToJpeg(await readFile(input.path), 'heic'));
  }
  await photo.autoOrient().resize(1080, 1920, { fit: 'cover' }).flatten()
    .png({ compressionLevel: 1 }).toFile(file);
  return {
    args: ['-framerate', String(fps), '-i', file],
    filter: 'scale=iw:ih:out_color_matrix=bt709:out_range=tv,format=yuv420p,' +
      `tpad=stop_mode=clone:stop=${input.frames - 1},` + photoMotion(input.frames, input.reverseZoom),
  };
}

async function videoSource(input: Clip) {
  const probe = await probeVideo(resolve(input.path));
  const duration = input.frames / fps;
  const offset = probe.durationSeconds == null ? input.offset :
    Math.min(input.offset, Math.max(0, probe.durationSeconds - duration));
  const streams = probe.raw.streams as Array<{ codec_type: string; color_transfer?: string }>;
  const transfer = streams.find(s => s.codec_type === 'video')?.color_transfer;
  const hdr = transfer === 'arib-std-b67' || transfer === 'smpte2084';
  // FFmpeg rotates phone video before filtering. Crop and scale before
  // converting HDR to floating-point RGB to keep 4K decodes bounded.
  const crop = "crop='min(iw,ih*9/16/sar)':'min(ih,iw*sar*16/9)'";
  const scale = hdr
    ? 'scale=1080:1920,zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,' +
      'tonemap=hable,zscale=t=bt709:m=bt709:r=tv'
    : 'scale=1080:1920:out_color_matrix=bt709:out_range=tv';
  return {
    args: ['-ss', String(offset), '-t', String(duration + 0.1), '-i', resolve(input.path)],
    filter: `setpts=PTS-STARTPTS,fps=${fps}:round=up,${crop},${scale},format=yuv420p,tpad=stop_mode=clone:stop=-1`,
  };
}

/** Normalize one shot. All clips have identical stream geometry and timebase for concatenation. */
export async function renderWeeklyClip(input: Clip): Promise<void> {
  if (!Number.isSafeInteger(input.frames) || input.frames < 1 ||
      !Number.isFinite(input.offset) || input.offset < 0) throw new Error('Invalid weekly clip timing');
  const bin = process.env.FFMPEG_PATH?.trim() || (typeof ffmpegStatic === 'string' ? ffmpegStatic : 'ffmpeg');
  async function encode({ args, filter }: { args: string[]; filter: string }) {
    await run(bin, [
      '-nostdin', '-y', '-loglevel', 'error', '-abort_on', 'empty_output_stream',
      '-filter_threads', '3', '-threads', '3', '-protocol_whitelist', 'file', ...args,
      '-map', '0:V:0', '-map_metadata', '-1', '-map_metadata:s', '-1', '-map_chapters', '-1', '-an',
      '-vf', filter + ',setsar=1', '-frames:v', String(input.frames), '-r', String(fps),
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '16', '-threads', '3', '-pix_fmt', 'yuv420p',
      '-color_primaries', 'bt709', '-color_trc', 'bt709', '-colorspace', 'bt709',
      '-movflags', '+faststart', '-f', 'mp4', resolve(input.outputPath),
    ], { timeout: 120_000 });
  }
  if (input.mediaType === 'video') return encode(await videoSource(input));
  return withTempDir('fr94-reel-clip-', async dir => encode(await photoSource(input, dir)));
}
