import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { promisify } from 'node:util';
import type { SupabaseClient } from '@supabase/supabase-js';
import ffmpegStatic from 'ffmpeg-static';

import { probeVideo } from '../../scripts/lib/video-preprocess';
import { storyVideoPath } from './story-video';

const id = '05a33c36-8282-4911-87df-8a40d8267360';
const original = id + '.mp4';
const prepared = 'instagram/' + id + '-3.mp4';
const ffmpeg = (...args: string[]) => promisify(execFile)(
  process.env.FFMPEG_PATH?.trim() || ffmpegStatic || 'ffmpeg', ['-nostdin', '-loglevel', 'error', ...args],
);

function storage(source: Blob, race = false) {
  const reads: string[] = [];
  const writes = new Map<string, Buffer>();
  const bucket = {
    exists: async (key: string) => ({ data: writes.has(key) }),
    download: async (key: string) => {
      reads.push(key);
      return { data: source };
    },
    upload: async (key: string, value: Buffer, options: object) => {
      assert.equal(key, prepared);
      assert.deepEqual(options, { upsert: false, contentType: 'video/mp4', cacheControl: '0' });
      writes.set(key, value);
      return { error: race ? new Error('Already exists') : null };
    },
  };
  const db = { storage: { from: (name: string) => {
    assert.equal(name, 'strava-stories');
    return bucket;
  } } } as unknown as SupabaseClient;
  return { db, reads, writes };
}

async function fixture(t: TestContext, seconds: number, audio = true, modern = false) {
  const dir = await mkdtemp(join(tmpdir(), 'story-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const input = join(dir, original);
  const output = join(dir, 'output.mp4');
  await ffmpeg('-f', 'lavfi', '-i', 'testsrc2=s=90x160:r=30:d=' + seconds,
    ...(audio ? ['-f', 'lavfi', '-i', 'sine=frequency=440:duration=' + seconds,
      '-ac', '2', '-ar', '48000', '-c:a', 'aac', '-b:a', modern ? '128k' : '160k'] : []),
    '-c:v', 'libx264', '-movflags', '+faststart', ...(modern ? ['-bf', '0', '-use_editlist', '0'] : []), input);
  const bytes = await readFile(input);
  assert.equal(bytes.includes('elst'), !modern);
  return { input, output, source: new Blob([bytes]) };
}

test('older Stories keep their exact video packets, lose edit lists and use lower bitrate AAC', async t => {
  const { input, output, source } = await fixture(t, 4);
  const { db, reads, writes } = storage(source);
  assert.equal(await storyVideoPath(db, id, 3), prepared);
  assert.equal(await storyVideoPath(db, id, 3), prepared);
  assert.deepEqual(reads, [original]);
  assert.deepEqual([...writes.keys()], [prepared]);
  const bytes = writes.get(prepared)!;
  assert.ok(bytes.indexOf('moov') > 0 && bytes.indexOf('moov') < bytes.indexOf('mdat'));
  assert.ok(!bytes.includes('elst'));
  await writeFile(output, bytes);
  const hash = async (path: string) => (await ffmpeg('-i', path, '-map', '0:v:0', '-c:v', 'copy',
    '-f', 'hash', '-hash', 'sha256', '-')).stdout;
  assert.equal(await hash(input), await hash(output));
  const probe = await probeVideo(output);
  const tracks = probe.raw.streams as Array<{ codec_name: string; bit_rate: string; sample_rate: string }>;
  const sound = tracks.find(s => s.codec_name === 'aac')!;
  assert.equal(Number(sound.sample_rate), 48_000);
  assert.ok(Number(sound.bit_rate) < 132_000);
  assert.equal(await storyVideoPath(storage(source, true).db, id, 3), prepared);
});

for (const audio of [true, false]) {
  test('short ' + (audio ? 'voiced' : 'silent') + ' draft is padded to 90 video frames', async t => {
    const { output, source } = await fixture(t, 1, audio);
    const { db, writes } = storage(source);
    assert.equal(await storyVideoPath(db, id, 3), prepared);
    const bytes = writes.get(prepared)!;
    assert.ok(!bytes.includes('elst'));
    await writeFile(output, bytes);
    const info = await probeVideo(output);
    assert.equal(info.hasAudio, audio);
    assert.ok(Number(info.durationSeconds) >= 3 && Number(info.durationSeconds) < 3.1);
    const [video] = info.raw.streams as Array<{ nb_frames: string }>;
    assert.equal(Number(video.nb_frames), 90);
  });
}

test('new compliant renders do not need another encode or upload', async t => {
  const { source } = await fixture(t, 3, true, true);
  const { db, writes } = storage(source);
  assert.equal(await storyVideoPath(db, id, 3), original);
  assert.equal(writes.size, 0);
});

test('invalid path, revision, corrupt video or oversized file never produces a copy', async () => {
  const { db, reads, writes } = storage(new Blob(['bad media']));
  await assert.rejects(storyVideoPath(db, '../' + id, 3), /Invalid Story revision/);
  await assert.rejects(storyVideoPath(db, id, 0), /Invalid Story revision/);
  assert.deepEqual(reads, []);
  await assert.rejects(storyVideoPath(db, id, 3), /Could not prepare/);
  assert.equal(writes.size, 0);
  const huge = storage({ size: 30 * 1024 * 1024 + 1 } as Blob);
  await assert.rejects(storyVideoPath(huge.db, id, 3), /Could not prepare/);
  assert.equal(huge.writes.size, 0);
});
