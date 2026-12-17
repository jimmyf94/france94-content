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
};

/** One transparent layer shared by the photo and video renderers. */
async function storyLayer(overlayPath: string): Promise<Buffer> {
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

  // Measure the artwork only. Transparent pixels shouldn't affect the contrast choice.
  let weight = 0;
  let luma = 0;
  for (let i = 0; i < data.length; i += 4) {
    const alpha = data[i + 3];
    weight += alpha;
    luma += alpha * (0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2]);
  }
  if (!weight) throw new Error('Empty recap PNG');
  // White and Strava orange benefit from dark backing. Use a stronger fade for
  // the medium-brightness orange / red variants than for pure black and white.
  const brightness = luma / weight;
  const lightInk = brightness >= 105;
  const tint = lightInk ? '#06101c' : '#fcfbf7';
  const opacity = brightness > 40 && brightness < 180 ? 0.88 : lightInk ? 0.62 : 0.78;
  const top = RECAP_BOTTOM - info.height;
  const gradient = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}">
    <linearGradient id="fade" gradientUnits="userSpaceOnUse" x1="0" x2="0" y1="0" y2="${HEIGHT}">
      <stop offset="${(top - 400) / HEIGHT}" stop-color="${tint}" stop-opacity="0"/>
      <stop offset="${top / HEIGHT}" stop-color="${tint}" stop-opacity="${opacity}"/>
      <stop offset="${RECAP_BOTTOM / HEIGHT}" stop-color="${tint}" stop-opacity="${opacity}"/>
      <stop offset="1" stop-color="${tint}" stop-opacity="0.22"/>
    </linearGradient>
    <rect width="100%" height="100%" fill="url(#fade)"/>
  </svg>`);
  const raw = { width: info.width, height: info.height, channels: info.channels };
  return sharp(gradient)
    .composite([{ input: data, raw, left: Math.floor((WIDTH - info.width) / 2), top }])
    .png()
    .toBuffer();
}

export async function renderStravaStory(opts: StoryInputs): Promise<void> {
  const layer = await storyLayer(opts.overlayPath);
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
