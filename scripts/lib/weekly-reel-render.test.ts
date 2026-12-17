import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import ffmpegStatic from 'ffmpeg-static';
import sharp from 'sharp';
import { probeVideo, withTempDir } from './video-preprocess.js';
import { renderWeeklyReel } from './weekly-reel-render.js';

const bin = process.env.FFMPEG_PATH?.trim() || (typeof ffmpegStatic === 'string' ? ffmpegStatic : 'ffmpeg');
const ffmpeg = (...args: string[]) => promisify(execFile)(bin, ['-loglevel', 'error', ...args], { encoding: 'buffer' });

async function stackFixture(dir: string) {
  // Three frames, with uneven spacing like the production variable-rate Stack.
  for (const [i, width] of [180, 600, 600].entries()) {
    await sharp(Buffer.from(`<svg width="1080" height="1920" xmlns="http://www.w3.org/2000/svg">
      <rect width="${width}" height="160" fill="white"/></svg>`)).png().toFile(join(dir, i + '.png'));
  }
  const path = join(dir, 'stack.webm');
  await ffmpeg('-framerate', '20', '-i', join(dir, '%d.png'),
    '-vf', "setpts='if(eq(N,0),0,if(eq(N,1),10,29))'", '-vsync', 'vfr', '-c:v', 'libvpx-vp9',
    '-pix_fmt', 'yuva420p', '-auto-alt-ref', '0', '-deadline', 'realtime', '-cpu-used', '8', path);
  return readFile(path);
}

test('replays complete Stories in order, preserves natural audio, then holds the white Stack on navy', async () => {
  await withTempDir('reel-check-', async dir => {
    const stack = await stackFixture(dir);
    const photo = await sharp(Buffer.from(`<svg width="1080" height="1920" xmlns="http://www.w3.org/2000/svg">
      <rect width="1080" height="1920" fill="#00ff00"/><rect width="56" height="1920" fill="yellow"/></svg>`))
      .jpeg().toBuffer();
    const raw = join(dir, 'video.mp4');
    const rotated = join(dir, 'rotated.mp4');
    const silent = join(dir, 'silent.mp4');
    await ffmpeg('-f', 'lavfi', '-i', 'color=red:s=1920x1080:r=30:d=1',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:v', 'libx264', '-c:a', 'aac', raw);
    await ffmpeg('-display_rotation', '-90', '-i', raw, '-metadata', 'location=+48.86+002.35/', '-c', 'copy', rotated);
    await ffmpeg('-f', 'lavfi', '-i', 'color=blue:s=1080x1920:r=30:d=0.5', '-c:v', 'libx264', silent);
    const stories = [
      { asset_id: 'photo', media_type: 'image' as const, bytes: photo },
      { asset_id: 'video', media_type: 'video' as const, bytes: await readFile(rotated) },
      { asset_id: 'silent', media_type: 'video' as const, bytes: await readFile(silent) },
    ];
    const reel = await renderWeeklyReel(stack, stories, async s => s.bytes);
    assert.deepEqual(reel.assetIds, ['photo', 'video', 'silent']);
    assert.deepEqual([reel.seconds, reel.videoCount, reel.photoCount], [5.5, 2, 1]);
    const path = join(dir, 'out.mp4');
    await writeFile(path, reel.mp4);
    const probe = await probeVideo(path);
    assert.deepEqual([probe.width, probe.height, probe.hasAudio, probe.latitude], [1080, 1920, true, null]);
    const [video, audio] = probe.raw.streams as Record<string, unknown>[];
    assert.equal(video.avg_frame_rate, '30/1');
    assert.equal(Number(video.nb_frames), 165);
    assert.ok(Math.abs(Number(audio.duration) - reel.seconds) < .03);

    // Check both sides of each cut and the last frame of the animation.
    const { stdout } = await ffmpeg('-i', path, '-vf', 'crop=1080:2:0:80,scale=108:2', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-');
    function expect(frame: number, x: number, rgb: number[]) {
      const start = frame * 108 * 2 * 3 + x * 3;
      const pixel = [...stdout.subarray(start, start + 3)];
      assert.ok(rgb.every((value, i) => Math.abs(value - pixel[i]) < 10), `frame ${frame} x${x} got [${pixel}]`);
    }
    for (const frame of [0, 74]) {
      expect(frame, 2, [255, 255, 0]);
      expect(frame, 42, [0, 255, 0]);
    }
    for (const frame of [75, 104]) expect(frame, 42, [255, 0, 0]);
    for (const frame of [105, 119]) expect(frame, 42, [0, 0, 255]);
    expect(120, 4, [255, 255, 255]);
    expect(134, 42, [12, 17, 26]);
    expect(135, 42, [255, 255, 255]);
    expect(164, 42, [255, 255, 255]);
    expect(164, 92, [12, 17, 26]);

    const { stdout: pcm } = await ffmpeg('-i', path, '-ac', '1', '-ar', '8000', '-f', 's16le', '-');
    const loud = (at: number) => pcm.subarray(at * 16000, at * 16000 + 800)
      .some((_, i) => !(i % 2) && Math.abs(pcm.readInt16LE(at * 16000 + i)) > 500);
    assert.deepEqual([1, 2.4, 2.55, 3.4, 3.6, 5].map(loud), [false, false, true, true, false, false]);
  });
});

test('rejects source-length footage and invalid Stack durations before encoding', async () => {
  await withTempDir('reel-limits-', async dir => {
    const stories = [{ asset_id: 'a', media_type: 'video' as const }];
    // A single frame with a long display duration keeps these fixtures small.
    const longStack = join(dir, 'long.webm');
    const longClip = join(dir, 'long.mp4');
    await ffmpeg('-f', 'lavfi', '-i', 'color=s=1080x1920:r=1/46', '-frames:v', '1',
      '-c:v', 'libvpx-vp9', '-deadline', 'realtime', longStack);
    await assert.rejects(renderWeeklyReel(await readFile(longStack), stories, async () => assert.fail()),
      /animation dimensions or duration/);
    await ffmpeg('-f', 'lavfi', '-i', 'color=s=1080x1920:r=1/17', '-frames:v', '1', '-c:v', 'libx264', longClip);
    await assert.rejects(renderWeeklyReel(await stackFixture(dir), stories, () => readFile(longClip)),
      /Invalid Story duration/);
  });
});
