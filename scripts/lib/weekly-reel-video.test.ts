import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import ffmpegStatic from 'ffmpeg-static';
import { probeVideo, withTempDir } from './video-preprocess.js';
import { renderVideoShot } from './weekly-reel-video.js';

const bin = process.env.FFMPEG_PATH?.trim() || (typeof ffmpegStatic === 'string' ? ffmpegStatic : 'ffmpeg');
const ffmpeg = (...args: string[]) => promisify(execFile)(bin, ['-loglevel', 'error', ...args], { encoding: 'buffer' });

async function pixels(path: string, frames: number) {
  const output = await probeVideo(path);
  const [v] = output.raw.streams as Record<string, unknown>[];
  assert.deepEqual([output.width, output.height, output.hasAudio, output.latitude], [1080, 1920, false, null]);
  assert.deepEqual([v.codec_name, v.pix_fmt, v.color_transfer, v.sample_aspect_ratio, v.avg_frame_rate, Number(v.nb_frames)],
    ['h264', 'yuv420p', 'bt709', '1:1', '30/1', frames]);
  const { stdout } = await ffmpeg('-i', path, '-vf', 'scale=12:24', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-');
  return (frame: number, x: number, y: number) => {
    const start = ((frame * 24 + y) * 12 + x) * 3;
    return [...stdout.subarray(start, start + 3)];
  };
}

test('a 0.3s cut at 1.5× seeks in source seconds and crops the landscape frame before scaling', async () => {
  await withTempDir('reel-speed-', async dir => {
    const path = join(dir, 'raw.mp4');
    const outputPath = join(dir, 'cut.mp4');
    await ffmpeg('-f', 'lavfi', '-i', 'color=red:s=640x360:r=60:d=1,' +
      "drawbox=x=200:y=0:w=240:h=360:c=lime:t=fill:enable='gte(t,0.2)'," +
      "drawbox=x=200:y=0:w=240:h=360:c=blue:t=fill:enable='gte(t,0.5)'",
    '-f', 'lavfi', '-i', 'sine=duration=1', '-metadata', 'location=+48.86+002.35/',
    '-c:v', 'libx264', '-c:a', 'aac', path);
    await renderVideoShot({ path, outputPath, frames: 9, offset: 0.2, speed: 1.5 });
    const rgb = await pixels(outputPath, 9);
    for (let frame = 0; frame < 9; frame++) {
      for (const x of [0, 11]) {
        const [red, green, blue] = rgb(frame, x, 12);
        assert.ok(red < 30 && (frame < 6 ? green > 210 : blue > 210), 'wrong frame at ' + frame);
      }
    }
    await assert.rejects(renderVideoShot({ path, outputPath, frames: 9, offset: 0.9, speed: 1.7 }), /Insufficient/);
  });
});

test('rotated phone HDR is upright SDR, with at most a short final hold', async () => {
  await withTempDir('reel-hdr-', async dir => {
    const raw = join(dir, 'camera.mp4');
    const path = join(dir, 'rotated.mov');
    const outputPath = join(dir, 'cut.mp4');
    await ffmpeg('-f', 'lavfi', '-i', 'color=white:s=320x180:r=30:d=0.3,drawbox=x=0:y=0:w=100:h=180:c=black:t=fill',
      '-color_primaries', 'bt2020', '-color_trc', 'arib-std-b67', '-colorspace', 'bt2020nc', '-c:v', 'libx264', raw);
    await ffmpeg('-display_rotation', '-90', '-i', raw, '-c', 'copy', path);
    await renderVideoShot({ path, outputPath, frames: 10, offset: 0, speed: 1 });
    const rgb = await pixels(outputPath, 10);
    assert.ok(rgb(0, 6, 2).every(c => c < 10));
    assert.ok(rgb(9, 6, 21).every(c => c > 150));
  });
});

test('rejects invalid cut parameters before opening footage', async () => {
  const shot = { path: 'input', outputPath: 'cut', frames: 9, offset: 0, speed: 1 };
  for (const change of [{ frames: 0 }, { frames: 1.5 }, { frames: 1351 }, { offset: -1 }, { offset: NaN },
    { speed: 0.99 }, { speed: 1.71 }, { speed: Infinity }, { outputPath: shot.path }]) {
    await assert.rejects(renderVideoShot({ ...shot, ...change }), /Invalid/);
  }
});
