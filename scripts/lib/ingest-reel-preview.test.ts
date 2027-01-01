import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { test } from 'node:test';
import { createClient } from '@supabase/supabase-js';
import ffmpegStatic from 'ffmpeg-static';
import { ingestReelPreview } from './ingest-reel-preview.js';
import { PREVIEW_BUCKET, PREVIEW_PREFIX, previewObjectPath } from './reel-preview-path.js';

const bin = process.env.FFMPEG_PATH || (typeof ffmpegStatic === 'string' ? ffmpegStatic : 'ffmpeg');
const clip = () => execFileSync(bin, ['-v', 'error', '-nostdin', '-f', 'lavfi',
  '-i', 'testsrc2=s=640x360:r=30:d=0.5', '-c:v', 'libx264', '-preset', 'ultrafast',
  '-movflags', 'empty_moov+frag_keyframe', '-f', 'mp4', 'pipe:1']);

function fixture(bytes: Buffer) {
  const id = randomUUID();
  const asset = {
    id, drive_file_id: 'private-id', mime_type: 'video/mp4', file_size: bytes.length,
    checksum: createHash('md5').update(bytes).digest('hex'), duration_seconds: 0.5,
    thumbnail_path: 'assets/' + id + '.jpg', hard_locked: false, usage_status: 'unused',
    candidate_eligibility: 'eligible',
  };
  const state = { public: false, fail: false };
  const stored = new Map<string, Buffer>();
  const uploads: { path: string; mime: string | null; upsert: string | null }[] = [];
  const requests: string[] = [];
  const db = createClient('https://db.invalid', 'test', { global: {
    fetch: async (url, options) => {
      const path = new URL(String(url)).pathname;
      requests.push(path);
      if (path === '/storage/v1/bucket/' + PREVIEW_BUCKET) return Response.json({ public: state.public });
      if (path === '/storage/v1/object/list/' + PREVIEW_BUCKET) {
        const { prefix, search } = JSON.parse(String(options?.body));
        if (prefix !== PREVIEW_PREFIX) throw new Error('Bad prefix');
        return Response.json([...stored.keys()].filter(k=>k.includes(search)).map(k=>({name:basename(k)})));
      }
      const start = '/storage/v1/object/' + PREVIEW_BUCKET + '/';
      if (!path.startsWith(start) || options?.method !== 'POST') throw new Error('Unexpected request');
      if (state.fail) return Response.json({ message: 'Unavailable' }, { status: 403 });
      const key = path.slice(start.length);
      const headers = new Headers(options.headers);
      uploads.push({ path:key, mime:headers.get('content-type'), upsert:headers.get('x-upsert') });
      stored.set(key, Buffer.from(options.body as Uint8Array));
      return Response.json({ Key: path });
    },
  } });
  return { db, asset, stored, state, uploads, requests };
}

test('Drive ingest uses the analysis bytes once and reuses the existing thumbnail and preview', async () => {
  const bytes = clip();
  const { db, asset, stored, uploads, requests } = fixture(bytes);
  const path = previewObjectPath(asset)!;
  assert.equal(await ingestReelPreview(db, asset, bytes), 'ready');
  assert.equal(await ingestReelPreview(db, asset, bytes), 'cached');
  assert.deepEqual(uploads, [{ path, mime: 'video/mp4', upsert: 'false' }]);
  const video = stored.get(path)!;
  assert.ok(video.indexOf('moov') > 0 && video.indexOf('moov') < video.indexOf('mdat'));
  assert.ok(requests.every(p => p.startsWith('/storage/v1/')));
  assert.equal(createHash('md5').update(bytes).digest('hex'), asset.checksum);
});

test('a missing Drive thumbnail can be filled independently without replacing an existing preview', async () => {
  const bytes = clip();
  const { db, asset, stored, uploads } = fixture(bytes);
  const path = previewObjectPath(asset)!;
  stored.set(path, bytes);
  const unthumbnailed = { ...asset, thumbnail_path: null, candidate_eligibility: 'manual_only' };
  assert.equal(await ingestReelPreview(db, unthumbnailed, bytes), 'ready');
  assert.equal(await ingestReelPreview(db, unthumbnailed, bytes), 'cached');
  assert.deepEqual(uploads, [{ path:path + '.jpg', mime:'image/jpeg', upsert:'false' }]);
  assert.equal(stored.get(path + '.jpg')!.readUInt16BE(0), 0xffd8);
});

test('Drive ingest skips unsupported, excluded, locked, archived and changed originals before storage', async () => {
  const bytes = Buffer.from('source');
  const { db, asset, requests } = fixture(bytes);
  for (const patch of [{ mime_type:'image/jpeg' }, { hard_locked:true }, { usage_status:'archived' },
    { usage_status:'hard_locked' }, { candidate_eligibility:'excluded' }, { candidate_eligibility:'stale' },
    { candidate_eligibility:'needs_review' }, { file_size:bytes.length + 1 }, { checksum:'0'.repeat(32) }]) {
    assert.equal(await ingestReelPreview(db, { ...asset, ...patch }, bytes), 'skipped');
  }
  assert.equal(requests.length, 0);
});

test('a public bucket, bad media or failed preview upload cannot fail the original import', async () => {
  const bytes = clip();
  const { db, asset, state, stored } = fixture(bytes);
  state.public = true;
  assert.equal(await ingestReelPreview(db, asset, bytes), 'unavailable');
  state.public = false;
  state.fail = true;
  assert.equal(await ingestReelPreview(db, asset, bytes), 'unavailable');
  const bad = Buffer.from('not video');
  assert.equal(await ingestReelPreview(db, fixture(bad).asset, bad), 'unavailable');
  assert.equal(stored.size, 0);
});

test('less than two minutes before the ingest deadline, leave previews for catch-up', async () => {
  const bytes = Buffer.from('source');
  const { db, asset, requests } = fixture(bytes);
  assert.equal(await ingestReelPreview(db, asset, bytes, Date.now() + 119_999), 'deferred');
  assert.equal(requests.length, 0);
});
