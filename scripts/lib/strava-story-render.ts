import { execFile } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import ffmpegStatic from 'ffmpeg-static';
import sharp from 'sharp';

import { probeVideo, withTempDir } from './video-preprocess.js';

const WIDTH = 1080;
const HEIGHT = 1920;
// Keep a small gutter on each side when a wide stats strip reaches the frame limit.
const MAX_OVERLAY_WIDTH = WIDTH - 2 * 12;
// Transparent padding is trimmed below. Keep the virtual ride grid inside the middle 70%.
const VIRTUAL_RIDE_WIDTH = Math.round(WIDTH * 0.7);
// Leave space below the recap for native stickers, above Instagram's own controls.
const RECAP_BOTTOM = 1380;
const run = promisify(execFile);

type StoryInputs = {
  sourcePath: string;
  clipVariant?: number;
  overlayPath: string;
  outputPath: string;
  mediaType: 'image' | 'video';
  discipline: string;
  sportType?: string | null;
  recolor?: 'white' | 'orange';
};

/** One transparent layer shared by the photo and video renderers. */
async function storyLayer({ overlayPath, discipline, sportType, recolor }: StoryInputs): Promise<Buffer> {
  const png = sharp(overlayPath, { limitInputPixels: 4096 * 4096 });
  const meta = await png.metadata();
  if (meta.format !== 'png' || !meta.hasAlpha) throw new Error('Expected a transparent recap PNG');

  const scale = discipline === 'Cycling' || discipline === 'Running' ? 1.15 ** 2 : 1;
  const maxWidth = sportType === 'VirtualRide' ? VIRTUAL_RIDE_WIDTH : MAX_OVERLAY_WIDTH;
  const { data, info } = await png
    .trim({ background: '#00000000', threshold: 1, lineArt: true })
    .resize(Math.min(maxWidth, Math.round(900 * scale)), Math.round(800 * scale), { fit: 'inside' })
    .toColourspace('srgb')
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  // When the preferred variant is missing, change the ink without touching alpha.
  const ink = recolor === 'white' ? [255, 255, 255] : [252, 82, 0];
  let hasInk = false;
  for (let i = 0; i < data.length; i += 4) {
    if (!data[i + 3]) continue;
    hasInk = true;
    if (!recolor) break;
    data.set(ink, i);
  }
  if (!hasInk) throw new Error('Empty recap PNG');

  const left = Math.floor((WIDTH - info.width) / 2);
  const raw = { width: info.width, height: info.height, channels: info.channels };
  return sharp(data, { raw })
    .extend({
      left, right: WIDTH - left - info.width,
      top: RECAP_BOTTOM - info.height, bottom: HEIGHT - RECAP_BOTTOM,
      background: '#00000000',
    })
    .png()
    .toBuffer();
}

export function storyClipOffset(seconds: number | null, variant = 0) {
  return Math.max(0, (seconds ?? 0) - 15) * ((variant % 3) / 2);
}

export async function renderStravaStory(opts: StoryInputs): Promise<void> {
  const layer = await storyLayer(opts);
  if (opts.mediaType === 'image') {
    await sharp(opts.sourcePath)
      .autoOrient()
      .resize(WIDTH, HEIGHT, { fit: 'cover' })
      .composite([{ input: layer }])
      .jpeg({ quality: 92, chromaSubsampling: '4:4:4' })
      .toFile(opts.outputPath);
    return;
  }

  const probe = await probeVideo(opts.sourcePath);
  // Cycle through the beginning, middle and end of longer clips.
  const offset = storyClipOffset(probe.durationSeconds, opts.clipVariant);
  const streams = probe.raw.streams as Array<{ codec_type: string; color_transfer?: string }>;
  const transfer = streams.find(s => s.codec_type === 'video')?.color_transfer;
  // Tone-map HDR phone footage before applying the SDR artwork.
  const toSdr = transfer === 'arib-std-b67' || transfer === 'smpte2084'
    ? ',zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=hable,zscale=t=bt709:m=bt709:r=tv,format=yuv420p'
    : '';
  // Instagram requires at least three seconds. Pad only the first 90 frames
  // with the last image so longer clips retain their exact length, even when
  // the source's audio duration and actual picture duration disagree.
  const transform = '[0:V:0]fps=30:start_time=0,split[head][tail];' +
    '[head]trim=end_frame=90,tpad=stop_mode=clone:stop=90,trim=end_frame=90[intro];' +
    '[tail]trim=start_frame=90,setpts=PTS-STARTPTS[rest];' +
    '[intro][rest]concat=n=2:v=1:a=0,' +
    `crop='min(iw,ih*9/16/sar)':'min(ih,iw*sar*16/9)',` +
    `scale=${WIDTH}:${HEIGHT},setsar=1${toSdr}[base];[base][1:v]overlay=0:0,` +
    'sidedata=mode=delete:type=DISPLAYMATRIX[out]';
  await withTempDir('fr94-story-', async dir => {
    const layerPath = path.join(dir, 'recap.png');
    await writeFile(layerPath, layer);
    const bin = process.env.FFMPEG_PATH?.trim() || (typeof ffmpegStatic === 'string' ? ffmpegStatic : 'ffmpeg');
    await run(bin, [
      '-nostdin', '-y', '-loglevel', 'error', '-abort_on', 'empty_output_stream',
      '-protocol_whitelist', 'file', ...(offset > 0 ? ['-ss', String(offset)] : []),
      '-t', '15', '-i', path.resolve(opts.sourcePath), '-i', layerPath,
      '-filter_complex', transform, '-map', '[out]', '-map_metadata', '-1', '-map_metadata:s', '-1', '-map_chapters', '-1',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'veryfast', '-crf', '18',
      '-maxrate', '12M', '-bufsize', '18M', '-r', '30', '-g', '60', '-bf', '0', '-x264-params', 'open-gop=0',
      ...(probe.hasAudio ? [
        '-map', '0:a:0', '-af', 'apad', '-shortest', '-c:a', 'aac', '-b:a', '128k', '-ar', '48000', '-ac', '2',
      ] : []),
      // The Story API forbids edit lists. Keep AAC priming from shifting the video clock.
      '-t', '15', '-avoid_negative_ts', 'disabled', '-use_editlist', '0',
      '-movflags', '+faststart', '-f', 'mp4', path.resolve(opts.outputPath),
    ], { timeout: 180_000 });
  });
}
