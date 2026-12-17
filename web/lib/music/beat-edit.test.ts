import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { promisify } from 'node:util';
import ffmpegStatic from 'ffmpeg-static';
import { NextRequest } from 'next/server';

import { probeVideo } from '../../../scripts/lib/video-preprocess';
import { POST } from '../../app/api/content-review/weekly-reels/[id]/beat-edit/route';
import { planBeatEdit } from './beat-edit';

const origin = 'https://studio.invalid';
const email = 'reviewer@example.invalid';
const actor = 'c3ad3077-a462-410a-83fc-b85c25d1f58a';
const reel = { id: '9c43d368-a5ee-40ff-bed5-be9f83aa40cb', attempts: 4, status: 'ready',
  week_number: 50, week_start: '2026-12-07', duration_seconds: 15.53, photo_count: 0 };
const audioId = '123456789';
const preview = 'https://media.cdninstagram.com/track?opaque=preview';
const session = { access_token: 'fixture', refresh_token: 'fixture', expires_at: Math.floor(Date.now() / 1000) + 3600 };
const cookie = 'sb-db-auth-token=base64-' + Buffer.from(JSON.stringify(session)).toString('base64url');
const base = '/storage/v1/object/';
const bucket = 'weekly-reels/';
const prefix = bucket + 'sync/' + reel.id + '/';
const source = bucket + reel.id + '-' + reel.attempts + '.mp4';

function edit(fields: object = {}, headers: Record<string, string> = {}) {
  const request = new NextRequest(origin + '/api/content-review/weekly-reels/' + reel.id + '/beat-edit', {
    method: 'POST', headers: { cookie, origin, 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ action: 'render', attempts: reel.attempts, audioId, ...fields }),
  });
  return POST(request, { params: Promise.resolve({ id: reel.id }) });
}

function setup(t: TestContext) {
  const env = {
    NEXT_PUBLIC_SUPABASE_URL: 'https://db.invalid', NEXT_PUBLIC_SUPABASE_ANON_KEY: 'test',
    SUPABASE_URL: 'https://db.invalid', SUPABASE_SERVICE_ROLE_KEY: 'test', ALLOWED_EMAILS: email,
    INSTAGRAM_GRAPH_ACCESS_TOKEN: 'graph-secret', INSTAGRAM_GRAPH_API_VERSION: 'v25.0', INSTAGRAM_BUSINESS_ACCOUNT_ID: '12345',
  };
  for (const [k,v] of Object.entries(env)) {
    const old = process.env[k];
    t.after(() => { if (old === undefined) delete process.env[k]; else process.env[k] = old; });
    process.env[k] = v;
  }
  const state = { apps: ['content'], pick: audioId, visible: true, afterLookup: () => {},
    audio: new Uint8Array(), master: new Uint8Array(), redirect: '', downloads: 0, uploads: 0 };
  const renders = new Map<string, Buffer>();
  const signatures: string[] = [];
  const external: string[] = [];
  const unexpected: string[] = [];
  t.after(() => assert.deepEqual(unexpected, []));
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    const { host, pathname: path, searchParams } = new URL(input);
    const method = init.method ?? 'GET';
    const matches = (fields: object) => Object.entries(fields).every(([key,v]) => searchParams.get(key) === 'eq.' + v);
    if (host === 'db.invalid') {
      if (path === '/auth/v1/user') return Response.json({ id: actor, email, app_metadata: { apps: state.apps } });
      if (path === '/rest/v1/weekly_reel_reviews' && method === 'GET') {
        return Response.json(state.visible && matches({ id: reel.id, attempts: reel.attempts }) ? [reel] : []);
      }
      if (path === '/rest/v1/studio_music_picks' && method === 'GET') {
        const mine = matches({ reel_id: reel.id, attempts: reel.attempts, user_id: actor, provider: 'instagram', track_id: state.pick });
        return Response.json(mine ? [{ track_id: state.pick }] : []);
      }
      if (path === base + source && method === 'GET') {
        state.downloads++;
        return new Response(state.master, { headers: { 'content-type': 'video/mp4' } });
      }
      if (path.startsWith(base + prefix) && method === 'HEAD') {
        state.afterLookup();
        return new Response(null, { status: renders.has(path) ? 200 : 404 });
      }
      if (path.startsWith(base + prefix) && method === 'POST' && Buffer.isBuffer(init.body)) {
        state.uploads++;
        renders.set(path, init.body);
        return Response.json({ Id: 'stored', Key: path.slice(base.length) });
      }
      if (path === base + 'list/weekly-reels' && method === 'POST') return Response.json([]);
      if (path.startsWith(base + 'sign/' + prefix) && method === 'POST') {
        signatures.push(path);
        return Response.json({ signedURL: path.slice('/storage/v1'.length) + '?token=private' });
      }
    } else {
      external.push(host);
      if (host === 'graph.facebook.com' && path === '/v25.0/' + audioId && method === 'GET') {
        return Response.json({ audio_id: audioId, title: 'Cadence', duration_in_ms: 99999, download_url: preview });
      }
      if (String(input) === preview && method === 'GET' && init.redirect === 'manual' && !new Headers(init.headers).has('authorization')) {
        return state.redirect ? Response.redirect(state.redirect) : new Response(state.audio);
      }
    }
    unexpected.push(method + ' ' + host + path);
    return new Response(null, { status: 403 });
  });
  return { state, external, renders, signatures };
}

test('editing requires Studio authorization, current revision, valid settings and the actor’s saved track', async t => {
  const { state, external } = setup(t);
  assert.equal((await edit({}, { cookie: '' })).status, 401);
  assert.equal((await edit({}, { origin: 'https://other.invalid' })).status, 403);
  state.apps = ['other'];
  assert.equal((await edit()).status, 403);
  state.apps = ['content'];
  for (const fields of [{ attempts: 3 }, { action: 'publish' }, { audioId: '../media' }, { url: preview },
    { cueMs: -1 }, { cueMs: 1.5 }, { cueMs: 600001 }]) assert.equal((await edit(fields)).status, 400);
  for (const pick of ['', '555']) {
    state.pick = pick;
    assert.equal((await edit()).status, 409);
  }
  assert.deepEqual(external, []);
});

test('preview redirects cannot leave the CDN or leak signed URLs on failure', async t => {
  const { state, external } = setup(t);
  state.redirect = 'https://other.invalid/file';
  const res = await edit({ action: 'analyze' });
  assert.equal(res.status, 503);
  assert.doesNotMatch(await res.text(), /opaque|other.invalid|graph-secret/);
  assert.deepEqual(external, ['graph.facebook.com','media.cdninstagram.com']);
});

const ffmpeg = (...args: string[]) => promisify(execFile)(process.env.FFMPEG_PATH?.trim() || ffmpegStatic || 'ffmpeg',
  ['-nostdin', '-loglevel', 'error', ...args]);

test('real AAC excerpt changes cut timing, private silent render is reused, withdrawal prevents signing', async t => {
  const { state, renders, signatures } = setup(t);
  const dir = await mkdtemp(join(tmpdir(), 'beat-edit-test-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const audio = join(dir, 'preview.m4a');
  const input = join(dir, 'source.mp4');
  const output = join(dir, 'synced.mp4');
  await ffmpeg('-f', 'lavfi', '-i', "aevalsrc='sin(2*PI*90*t)*exp(-45*mod(t,0.5))':d=22", '-c:a', 'aac', audio);
  state.audio = new Uint8Array(await readFile(audio));
  const analysis = await edit({ action: 'analyze' });
  assert.equal(analysis.status, 200);
  const data = await analysis.json();
  assert.ok(Math.abs(data.bpm - 120) < .5 && Math.abs(data.trackSeconds - 22) < .1);
  assert.ok(data.waveform.length && data.cueMs === data.suggestedMs && data.cueMs <= data.maxMs);
  assert.equal(data.cuts, 13);
  assert.equal(data.duration, 466 / 30);
  assert.equal((await edit({ cueMs: data.maxMs + 1 })).status, 400);
  const zero = await planBeatEdit(reel, audioId, 0);
  const shifted = await planBeatEdit(reel, audioId, 170);
  assert.equal(zero.result.cueMs, 0);
  assert.notDeepEqual(shifted.target, zero.target);
  assert.equal(state.downloads, 0);
  await ffmpeg('-f', 'lavfi', '-i', 'color=blue:s=90x160:r=30:d=15.53', '-f', 'lavfi', '-i',
    'sine=frequency=440:duration=15.53', '-c:v', 'libx264', '-c:a', 'aac', input);
  state.master = new Uint8Array(await readFile(input));
  for (let n = 0; n < 2; n++) {
    const response = await edit({ cueMs: 170 });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    const result = await response.json();
    assert.equal(result.cueMs, 170);
    assert.ok(result.moved > 0);
    assert.equal(result.audioUrl, preview);
    assert.match(result.filename, /170ms-silent\.mp4$/);
    assert.equal(new URL(result.downloadUrl).searchParams.get('download'), result.filename);
    assert.equal(new URL(result.videoUrl).pathname, signatures[0]);
  }
  assert.equal(state.uploads, 1);
  assert.equal(state.downloads, 1);
  assert.equal(signatures.length, 4);
  const [[path, bytes]] = renders;
  assert.match(path.slice((base + prefix).length), /^4-[a-f0-9]{24}\.mp4$/);
  await writeFile(output, bytes);
  const info = await probeVideo(output);
  assert.equal(info.hasAudio, false);
  assert.ok(Math.abs(Number(info.durationSeconds) - 466 / 30) < .01);
  state.afterLookup = () => { state.pick = '999'; };
  assert.equal((await edit({ cueMs: 170 })).status, 409);
  state.pick = audioId;
  state.afterLookup = () => { state.visible = false; };
  assert.equal((await edit({ cueMs: 170 })).status, 400);
  assert.equal(signatures.length, 4);
});
