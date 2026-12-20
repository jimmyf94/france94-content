import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import ffmpegStatic from 'ffmpeg-static';
import sharp from 'sharp';
import { renderStravaStory, storyClipOffset } from './strava-story-render.js';
import { probeVideo, withTempDir } from './video-preprocess.js';

test('regeneration cycles full-length sections and leaves short clips intact', () => {
  assert.deepEqual([0, 1, 2, 3].map(n => storyClipOffset(85, n)), [0, 35, 70, 0]);
  for (const duration of [null, 11.01, 15]) assert.equal(storyClipOffset(duration, 2), 0);
});

const bin = process.env.FFMPEG_PATH?.trim() || (typeof ffmpegStatic === 'string' ? ffmpegStatic : 'ffmpeg');
const ffmpeg = (...args: string[]) => promisify(execFile)(bin, ['-loglevel', 'error', ...args]);

async function assertStoryVideo(file: string, frames: number, withAudio: boolean) {
  const bytes = await readFile(file);
  const moov = bytes.indexOf('moov');
  const mdat = bytes.indexOf('mdat');
  assert.ok(moov > 0 && moov < mdat);
  assert.equal(bytes.subarray(moov, mdat).includes('elst'), false, 'Instagram rejects MP4 edit lists');
  const probe = await probeVideo(file);
  const streams = probe.raw.streams as Array<{
    codec_type: string; codec_name: string; pix_fmt: string; has_b_frames: number;
    avg_frame_rate: string; nb_frames: string; channels: number; sample_rate: string; bit_rate: string;
  }>;
  const video = streams.find(s => s.codec_type === 'video')!;
  assert.deepEqual([video.codec_name, video.pix_fmt, video.has_b_frames, video.avg_frame_rate, Number(video.nb_frames)],
    ['h264', 'yuv420p', 0, '30/1', frames]);
  const audio = streams.find(s => s.codec_type === 'audio');
  assert.equal(!!audio, withAudio);
  if (audio) {
    assert.deepEqual([audio.codec_name, audio.channels, audio.sample_rate], ['aac', 2, '48000']);
    // The encoder targets 128 kbit/s. Silence can reduce average bitrate.
    assert.ok(Number(audio.bit_rate) > 0 && Number(audio.bit_rate) < 132000);
  }
  return probe;
}

async function overlay(dir: string, color = '#FC5200', opacity = 1) {
  const file = path.join(dir, 'recap.png');
  await sharp(Buffer.from(`<svg width="2048" height="1024" xmlns="http://www.w3.org/2000/svg">
    <path d="M124 12h1800v900H124z M324 212v500h1400V212z" fill="${color}" fill-opacity="${opacity}" fill-rule="evenodd"/>
  </svg>`)).png().toFile(file);
  return file;
}

async function pixel(file: string, left: number, top: number) {
  return sharp(file).extract({ left, top, width: 1, height: 1 }).raw().toBuffer();
}

// Measure the artwork on a black frame, ignoring compression noise.
async function artworkBounds(file: string) {
  const { info } = await sharp(file).trim({ background: 'black', threshold: 150, lineArt: true })
    .raw().toBuffer({ resolveWithObject: true });
  return [info.width, info.height, -info.trimOffsetLeft!, -info.trimOffsetTop! + info.height];
}

test('bike and run overlays grow to 1058 px tall or leave 12 px side margins, with sticker space below', async () => {
  await withTempDir('story-scale-', async dir => {
    const sourcePath = path.join(dir, 'source.jpg');
    const outputPath = path.join(dir, 'story.jpg');
    const wide = await overlay(dir);
    const tall = path.join(dir, 'tall.png');
    await sharp(wide).rotate(90).toFile(tall);
    await sharp({ create: { width: 108, height: 192, channels: 3, background: 'black' } }).jpeg().toFile(sourcePath);
    for (const [discipline, overlayPath, width, height] of [
      ['Cycling', tall, 529, 1058], ['Running', tall, 529, 1058],
      ['Cycling', wide, 1056, 528], ['Running', wide, 1056, 528],
      ['Swimming', tall, 400, 800], ['Strength', wide, 900, 450],
    ] as const) {
      await renderStravaStory({ sourcePath, outputPath, overlayPath, mediaType: 'image', discipline });
      assert.deepEqual(await artworkBounds(outputPath), [width, height, Math.floor((1080 - width) / 2), 1380], discipline);
    }
  });
});

test('virtual ride grids retain 15% side margins after transparent padding is trimmed', async () => {
  await withTempDir('story-virtual-', async dir => {
    const sourcePath = path.join(dir, 'source.jpg');
    const outputPath = path.join(dir, 'story.jpg');
    await sharp({ create: { width: 108, height: 192, channels: 3, background: 'black' } }).jpeg().toFile(sourcePath);
    await renderStravaStory({
      sourcePath, outputPath, overlayPath: await overlay(dir, 'white'),
      mediaType: 'image', discipline: 'Cycling', sportType: 'VirtualRide',
    });
    assert.deepEqual(await artworkBounds(outputPath), [756, 378, 162, 1380]);
  });
});

test('photo uses EXIF rotation, respects PNG alpha, and reserves sticker space', async () => {
  await withTempDir('story-photo-', async dir => {
    const sourcePath = path.join(dir, 'photo.jpg');
    const outputPath = path.join(dir, 'story.jpg');
    await sharp(Buffer.from(`<svg width="320" height="180" xmlns="http://www.w3.org/2000/svg">
      <rect width="320" height="180" fill="white"/><rect width="80" height="180" fill="red"/>
    </svg>`)).withMetadata({ orientation: 6 }).jpeg().toFile(sourcePath);
    await renderStravaStory({ sourcePath, outputPath, overlayPath: await overlay(dir), mediaType: 'image', discipline: 'Strength' });
    const meta = await sharp(outputPath).metadata();
    assert.deepEqual([meta.width, meta.height, meta.format, meta.orientation], [1080, 1920, 'jpeg', undefined]);
    const [red, green] = await pixel(outputPath, 540, 300);
    assert.ok(red > 220 && green < 20);
    const ink = await pixel(outputPath, 540, 960);
    assert.ok(ink[0] > 245 && Math.abs(ink[1] - 82) < 5 && ink[2] < 5);
    assert.ok((await pixel(outputPath, 540, 1100)).every(channel => channel > 250));
    assert.ok((await pixel(outputPath, 540, 1450)).every(channel => channel > 250));
  });
});

test('monochrome stats use orange ink without changing their opacity', async () => {
  await withTempDir('story-stats-', async dir => {
    const sourcePath = path.join(dir, 'source.jpg');
    const outputPath = path.join(dir, 'story.jpg');
    await sharp({ create: { width: 108, height: 192, channels: 3, background: 'white' } }).jpeg().toFile(sourcePath);
    for (const color of ['white', 'black']) {
      const overlayPath = await overlay(dir, color, 0.5);
      await renderStravaStory({ sourcePath, outputPath, overlayPath, mediaType: 'image', discipline: 'Running', recolor: 'orange' });
      const [r, g, b] = await pixel(outputPath, 540, 960);
      assert.ok(r > 248 && Math.abs(g - 168) < 5 && Math.abs(b - 127) < 5);
      assert.ok((await pixel(outputPath, 540, 1100)).every(channel => channel > 250));
    }
  });
});

test('swim stats keep native white or recolor to white with the original alpha and no fade', async () => {
  await withTempDir('story-swim-', async dir => {
    const sourcePath = path.join(dir, 'source.jpg');
    const outputPath = path.join(dir, 'story.jpg');
    await sharp({ create: { width: 108, height: 192, channels: 3, background: '#404040' } }).jpeg().toFile(sourcePath);
    for (const color of ['white', 'black', '#FC5200']) {
      const overlayPath = await overlay(dir, color, 0.5);
      const recolor = color === 'white' ? undefined : 'white';
      await renderStravaStory({ sourcePath, outputPath, overlayPath, mediaType: 'image', discipline: 'Swimming', recolor });
      assert.ok((await pixel(outputPath, 540, 960)).every(channel => Math.abs(channel - 160) < 5));
      assert.ok((await pixel(outputPath, 540, 1100)).every(channel => Math.abs(channel - 64) < 5));
    }
  });
});

test('non-PNG files and blank overlays do not produce a reviewable draft', async () => {
  await withTempDir('story-invalid-', async dir => {
    const sourcePath = path.join(dir, 'photo.jpg');
    const outputPath = path.join(dir, 'story.jpg');
    await sharp({ create: { width: 100, height: 100, channels: 3, background: 'white' } }).jpeg().toFile(sourcePath);
    const opts = { sourcePath, outputPath, mediaType: 'image' as const, discipline: 'Running' };
    await assert.rejects(renderStravaStory({ ...opts, overlayPath: sourcePath }), /transparent recap/);
    await assert.rejects(renderStravaStory({ ...opts, overlayPath: await overlay(dir, 'none') }), /Empty recap/);
  });
});

test('video preserves audio, strips location, clips to 15s and keeps the overlay to the end', async () => {
  await withTempDir('story-video-', async dir => {
    const sourcePath = path.join(dir, 'video.mp4');
    const outputPath = path.join(dir, 'story.mp4');
    await ffmpeg('-f', 'lavfi', '-i', 'color=black:s=320x180:r=10:d=16',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=16', '-metadata', 'location=+48.86+002.35/',
      '-c:v', 'libx264', '-c:a', 'aac', sourcePath);
    await renderStravaStory({ sourcePath, outputPath, overlayPath: await overlay(dir), mediaType: 'video', discipline: 'Cycling' });
    const result = await assertStoryVideo(outputPath, 450, true);
    assert.deepEqual([result.width, result.height, result.hasAudio, result.latitude], [1080, 1920, true, null]);
    assert.equal(result.durationSeconds, 15);
    assert.ok((await stat(outputPath)).size < 30_000_000);
    const frame = path.join(dir, 'frame.png');
    await ffmpeg('-ss', '14.8', '-i', outputPath, '-frames:v', '1', frame);
    assert.deepEqual(await artworkBounds(frame), [1056, 528, 12, 1380]);
    const ink = await pixel(frame, 540, 960);
    assert.ok(ink[0] > 230 && Math.abs(ink[1] - 82) < 15 && ink[2] < 15);
    assert.ok((await pixel(frame, 540, 1100)).every(channel => channel < 10));
  });
});

test('silent rotated clips hold the last frame to the three-second minimum and play upright', async () => {
  await withTempDir('story-rotate-', async dir => {
    const original = path.join(dir, 'original.mp4');
    const sourcePath = path.join(dir, 'rotated.mp4');
    const outputPath = path.join(dir, 'story.mp4');
    await ffmpeg('-f', 'lavfi', '-i', 'color=black:s=320x180:r=30:d=0.5,drawbox=x=0:y=0:w=80:h=180:color=red:t=fill',
      '-c:v', 'libx264', original);
    await ffmpeg('-display_rotation', '-90', '-i', original, '-c', 'copy', sourcePath);
    await renderStravaStory({ sourcePath, outputPath, overlayPath: await overlay(dir), mediaType: 'video', discipline: 'Running' });
    const result = await assertStoryVideo(outputPath, 90, false);
    assert.deepEqual([result.width, result.height, result.hasAudio, result.durationSeconds], [1080, 1920, false, 3]);
    const frame = path.join(dir, 'frame.png');
    await ffmpeg('-ss', '2.9', '-i', outputPath, '-frames:v', '1', frame);
    const [red, green] = await pixel(frame, 540, 300);
    assert.ok(red > 220 && green < 20);
    assert.ok((await pixel(frame, 16, 1050))[0] > 230);
    assert.ok((await pixel(frame, 6, 1050))[0] < 10);
  });
});

test('the three-second minimum uses picture frames even when the audio is longer', async () => {
  await withTempDir('story-brief-', async dir => {
    const sourcePath = path.join(dir, 'video.mp4');
    const outputPath = path.join(dir, 'story.mp4');
    const overlayPath = await overlay(dir);
    for (const [seconds, frames] of [[1, 90], [4, 120]]) {
      await ffmpeg('-y', '-f', 'lavfi', '-i', 'color=black:s=320x180:r=30:d=' + seconds,
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=5', '-c:v', 'libx264', '-c:a', 'aac', sourcePath);
      await renderStravaStory({ sourcePath, outputPath, overlayPath, mediaType: 'video', discipline: 'Cycling' });
      const result = await assertStoryVideo(outputPath, frames, true);
      assert.equal(result.durationSeconds, frames / 30);
    }
  });
});
