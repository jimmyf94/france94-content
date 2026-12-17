import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import ffmpegStatic from 'ffmpeg-static';

import { probeVideo } from '../../../scripts/lib/video-preprocess';
import { retimeVideo } from './retime';

const ffmpeg = (...args: string[]) => promisify(execFile)(
  process.env.FFMPEG_PATH?.trim() || ffmpegStatic || 'ffmpeg',
  ['-nostdin', '-loglevel', 'error', ...args], { encoding: 'buffer' },
);

test('silent synced video changes shots on the exact requested frames and preserves duration', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'sync-test-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const input = join(dir, 'source.mp4');
  const output = join(dir, 'synced.mp4');
  const colors = ['red', 'lime', 'blue', 'white'];
  await ffmpeg(...colors.flatMap(c => ['-f', 'lavfi', '-i', `color=${c}:s=90x160:r=30:d=0.3`]),
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1.2',
    '-filter_complex', '[0:v][1:v][2:v][3:v]concat=n=4:v=1:a=0[v]', '-map', '[v]', '-map', '4:a',
    '-c:v', 'libx264', '-c:a', 'aac', '-metadata', 'title=private', input);
  const master = await readFile(input);
  const mp4 = await retimeVideo(master, [9, 18, 27], [6, 20, 23], 36);
  await writeFile(output, mp4);
  assert.ok(mp4.indexOf('moov') > 0 && mp4.indexOf('moov') < mp4.indexOf('mdat'));
  assert.equal(mp4.includes('private'), false);
  const video = await probeVideo(output);
  assert.equal(video.width, 1080);
  assert.equal(video.height, 1920);
  assert.equal(video.hasAudio, false);
  assert.equal(video.durationSeconds, 1.2);
  const [stream] = video.raw.streams as Array<{ codec_name: string; avg_frame_rate: string }>;
  assert.equal(stream.codec_name, 'h264');
  assert.equal(stream.avg_frame_rate, '30/1');
  // Sample an actual pixel of every decoded frame, including both sides of each cut.
  const frames = (await ffmpeg('-i', output, '-vf', 'crop=2:2,format=rgb24', '-f', 'rawvideo', '-')).stdout;
  assert.equal(frames.length, 36 * 12);
  for (let i = 0; i < 36; i++) {
    const rgb = Array.from(frames.subarray(i * 12, i * 12 + 3), v => Number(v > 127)).join('');
    assert.equal(rgb, i < 6 ? '100' : i < 20 ? '010' : i < 23 ? '001' : '111', 'frame ' + i);
  }
  await assert.rejects(retimeVideo(master, [9, 18, 27], [6, 20, 23], 40), /Incomplete weekly edit/);
});

test('malformed or out-of-range cuts cannot reach the ffmpeg filter', async () => {
  const file = Buffer.from('not an MP4');
  for (const cuts of [[1], [1, 1], [0, 3], [3, 2], [1, 10], [3.5, 6], [3, NaN]]) {
    await assert.rejects(retimeVideo(file, [3, 7], cuts, 10), /Invalid weekly edit/);
    await assert.rejects(retimeVideo(file, cuts, [3, 7], 10), /Invalid weekly edit/);
  }
  await assert.rejects(retimeVideo(file, [], [], 0), /Invalid weekly edit/);
  await assert.rejects(retimeVideo(file, [], [], 1_000_000), /Invalid weekly edit/);
  await assert.rejects(retimeVideo(file, [], [], 30));
});
