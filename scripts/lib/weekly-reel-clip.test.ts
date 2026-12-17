import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import ffmpegStatic from 'ffmpeg-static';
import sharp from 'sharp';
import { probeVideo, withTempDir } from './video-preprocess.js';
import { renderWeeklyClip } from './weekly-reel-clip.js';

const bin = process.env.FFMPEG_PATH?.trim() || (typeof ffmpegStatic === 'string' ? ffmpegStatic : 'ffmpeg');
const ffmpeg = (...args: string[]) => promisify(execFile)(bin, ['-loglevel', 'error', ...args], { encoding: 'buffer' });

async function check(file: string, frames: number) {
  const probe = await probeVideo(file);
  const [stream] = probe.raw.streams as Record<string, unknown>[];
  assert.deepEqual([probe.width, probe.height, probe.hasAudio, probe.latitude], [1080, 1920, false, null]);
  assert.deepEqual([stream.codec_name, stream.pix_fmt, stream.color_transfer, stream.sample_aspect_ratio,
    stream.avg_frame_rate, Number(stream.nb_frames)], ['h264', 'yuv420p', 'bt709', '1:1', '30/1', frames]);
}

test('EXIF-oriented photos move in both directions without changing shot length', async () => {
  await withTempDir('reel-still-', async dir => {
    const path = join(dir, 'source');
    const outputPath = join(dir, 'shot.mp4');
    await sharp(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180">' +
      '<rect y="50" width="320" height="80" fill="white"/></svg>')).flatten()
      .withMetadata({ orientation: 6 }).jpeg().toFile(path);
    for (const reverseZoom of [false, true]) {
      await renderWeeklyClip({ path, mediaType: 'image', outputPath, frames: 10, offset: 0, reverseZoom });
      await check(outputPath, 10);
      const { stdout } = await ffmpeg('-i', outputPath, '-vf', 'crop=1080:2:0:960', '-pix_fmt', 'gray',
        '-f', 'rawvideo', '-');
      const widths = Array.from({ length: 10 }, (_, i) =>
        stdout.subarray(i * 2160, i * 2160 + 1080).filter(v => v > 128).length);
      if (reverseZoom) widths.reverse();
      assert.ok(Math.abs(widths[0] - 480) <= 2 && Math.abs(widths[9] - 509) <= 2);
      assert.ok(widths.every((width, i) => !i || width > widths[i - 1]));
    }
  });
});

test('short rotated HLG footage pads to the requested length as silent SDR without GPS', async () => {
  await withTempDir('reel-motion-', async dir => {
    const path = join(dir, 'source.mp4');
    const original = join(dir, 'original.mp4');
    const outputPath = join(dir, 'shot.mp4');
    await ffmpeg('-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=25:d=0.2', '-f', 'lavfi', '-i',
      'sine=duration=0.2', '-color_primaries', 'bt2020', '-color_trc', 'arib-std-b67',
      '-colorspace', 'bt2020nc', '-c:v', 'libx264', '-c:a', 'aac', original);
    await ffmpeg('-display_rotation', '-90', '-i', original, '-metadata', 'location=+48.86+002.35/',
      '-c', 'copy', path);
    await renderWeeklyClip({ path, mediaType: 'video', outputPath, frames: 12, offset: 1, reverseZoom: false });
    await check(outputPath, 12);
  });
});
