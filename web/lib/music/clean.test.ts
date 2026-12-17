import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import type { SupabaseClient } from '@supabase/supabase-js';
import ffmpegStatic from 'ffmpeg-static';

import { cleanReel } from './clean';

const id = '05a33c36-8282-4911-87df-8a40d8267360';
const original = id + '-3.mp4';
const silent = id + '-3-silent.mp4';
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
      assert.equal(key, silent);
      assert.deepEqual(options, { upsert: false, contentType: 'video/mp4', cacheControl: '0' });
      writes.set(key, value);
      return { error: race ? new Error('Already exists') : null };
    },
  };
  const db = { storage: { from: (name: string) => {
    assert.equal(name, 'weekly-reels');
    return bucket;
  } } } as unknown as SupabaseClient;
  return { db, reads, writes };
}

test('silent Reel keeps the video stream intact, drops the soundtrack and private metadata, and is reused', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'clean-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const input = join(dir, original);
  const output = join(dir, silent);
  await ffmpeg('-f', 'lavfi', '-i', 'testsrc2=s=90x160:r=30:d=1',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-metadata', 'title=private',
    '-c:v', 'libx264', '-c:a', 'aac', input);
  const source = new Blob([await readFile(input)]);
  const { db, reads, writes } = storage(source);
  assert.equal(await cleanReel(db, id, 3), silent);
  assert.equal(await cleanReel(db, id, 3), silent);
  assert.deepEqual(reads, [original]);
  assert.deepEqual([...writes.keys()], [silent]);
  await writeFile(output, writes.get(silent)!);
  const fingerprint = async (path: string) => (await ffmpeg('-i', path, '-map', '0:v:0', '-c:v', 'copy',
    '-f', 'hash', '-hash', 'sha256', '-')).stdout;
  assert.equal(await fingerprint(input), await fingerprint(output));
  await assert.rejects(ffmpeg('-i', output, '-map', '0:a:0', '-f', 'null', '-'), /matches no streams/i);
  assert.doesNotMatch((await ffmpeg('-i', output, '-f', 'ffmetadata', '-')).stdout, /private/);
  assert.equal(await cleanReel(storage(source, true).db, id, 3), silent);
});

test('malformed paths, bad versions and oversized or corrupt MP4s never produce an upload', async () => {
  const { db, reads, writes } = storage(new Blob(['bad media']));
  await assert.rejects(cleanReel(db, '../' + id, 3), /Invalid Reel revision/);
  await assert.rejects(cleanReel(db, id, 0), /Invalid Reel revision/);
  assert.deepEqual(reads, []);
  await assert.rejects(cleanReel(db, id, 3), /Could not prepare/);
  assert.equal(writes.size, 0);
  const huge = storage({ size: 50 * 1024 * 1024 + 1 } as Blob);
  await assert.rejects(cleanReel(huge.db, id, 3), /Could not prepare/);
  assert.equal(huge.writes.size, 0);
});
