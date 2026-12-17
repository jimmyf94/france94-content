import { execFile } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import ffmpegStatic from 'ffmpeg-static';
import sharp from 'sharp';

import { probeVideo, withTempDir } from './video-preprocess.js';

const WIDTH = 1080;
const HEIGHT = 1920;
// Leave space below the recap for native stickers, above Instagram's own controls.
const RECAP_BOTTOM = 1380;
const run = promisify(execFile);

type StoryInputs = {
  sourcePath: string;
  overlayPath: string;
  outputPath: string;
  mediaType: 'image' | 'video';
  recolorOrange?: boolean;
};

/** One transparent layer shared by the photo and video renderers. */
async function storyLayer(overlayPath: string, recolorOrange = false): Promise<Buffer> {
  const png = sharp(overlayPath, { limitInputPixels: 4096 * 4096 });
  const meta = await png.metadata();
  if (meta.format !== 'png' || !meta.hasAlpha) throw new Error('Expected a transparent recap PNG');

  const { data, info } = await png
    .trim({ background: '#00000000', threshold: 1, lineArt: true })
    .resize(900, 800, { fit: 'inside' })
    .toColourspace('srgb')
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  // Some stats exports have only monochrome artwork. Keep its exact alpha,
  // including antialiased edges and translucent details.
  let hasInk = false;
  for (let i = 0; i < data.length; i += 4) {
    if (!data[i + 3]) continue;
    hasInk = true;
    if (!recolorOrange) break;
    data[i] = 0xfc;
    data[i + 1] = 0x52;
    data[i + 2] = 0;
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

export async function renderStravaStory(opts: StoryInputs): Promise<void> {
  const layer = await storyLayer(opts.overlayPath, opts.recolorOrange);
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
  const streams = probe.raw.streams as Array<{ codec_type: string; color_transfer?: string }>;
  const transfer = streams.find(s => s.codec_type === 'video')?.color_transfer;
  // Tone-map HDR phone footage before applying the SDR artwork.
  const toSdr = transfer === 'arib-std-b67' || transfer === 'smpte2084'
    ? ',zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=hable,zscale=t=bt709:m=bt709:r=tv,format=yuv420p'
    : '';
  // ffmpeg auto-rotates before cropping. Respect sample aspect ratio on non-square sources.
  const transform = `[0:V:0]fps=30,crop='min(iw,ih*9/16/sar)':'min(ih,iw*sar*16/9)',` +
    `scale=${WIDTH}:${HEIGHT},setsar=1${toSdr}[base];[base][1:v]overlay=0:0[out]`;
  await withTempDir('fr94-story-', async dir => {
    const layerPath = path.join(dir, 'recap.png');
    await writeFile(layerPath, layer);
    const bin = process.env.FFMPEG_PATH?.trim() || (typeof ffmpegStatic === 'string' ? ffmpegStatic : 'ffmpeg');
    await run(bin, [
      '-nostdin', '-y', '-loglevel', 'error', '-abort_on', 'empty_output_stream',
      '-protocol_whitelist', 'file', '-t', '15', '-i', path.resolve(opts.sourcePath), '-i', layerPath,
      '-filter_complex', transform, '-map', '[out]', '-map_metadata', '-1', '-map_metadata:s', '-1', '-map_chapters', '-1',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'veryfast', '-crf', '18',
      '-maxrate', '12M', '-bufsize', '18M',
      ...(probe.hasAudio ? [
        '-map', '0:a:0', '-af', 'apad', '-shortest', '-c:a', 'aac', '-b:a', '160k', '-ar', '48000', '-ac', '2',
      ] : []),
      '-t', '15', '-movflags', '+faststart', '-f', 'mp4', path.resolve(opts.outputPath),
    ], { timeout: 180_000 });
  });
}
