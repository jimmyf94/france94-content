import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { NextRequest } from 'next/server';
import { timelineFrames } from '@fr94/reel-timeline';
import { POST } from '../app/api/content-review/reels/route';
import { GET as search, POST as upload } from '../app/api/content-review/candidates/[id]/timeline/assets/route';
import { PATCH } from '../app/api/content-review/candidates/[id]/timeline/route';
import { asTimelineAsset } from './timeline-assets';
import { newReelTimeline } from './new-reel';

const row = (mime_type: string, duration_seconds = 8) => ({
  id: randomUUID(), drive_file_id: randomUUID(), mime_type, duration_seconds,
  status: 'processed', candidate_eligibility: 'manual_only',
});
const first = row('video/webm', 300), second = row('video/mp4'), third = row('image/png');
const audio = row('audio/mp4'), locked = { ...row('video/webm'), hard_locked: true };
const video = asTimelineAsset(first)!, short = asTimelineAsset(second)!, photo = asTimelineAsset(third)!;

test('the picker leaves short cuts intact and shares the remaining time among longer videos', () => {
  assert.equal(timelineFrames(newReelTimeline([video])), 3600);
  assert.equal(timelineFrames(newReelTimeline([short, photo])), 330);
  const sources = [video, short, video, photo, video, { ...short, sourceFrames: 1 }];
  const timeline = newReelTimeline(sources);
  assert.deepEqual(timeline.clips.map(c => c.outFrame), [1089, 240, 1090, 90, 1090, 1]);
  assert.deepEqual(timeline.clips.map(c => c.assetId), sources.map(s => s.assetId));
  assert.equal(timeline.clips[0].sourceFrames, 9000);
  assert.equal(timelineFrames(timeline), 3600);
  assert.deepEqual(newReelTimeline(sources), timeline);
  const max = newReelTimeline(Array(40).fill(video));
  assert.ok(max.clips.every(c => c.outFrame === 90));
  assert.throws(() => newReelTimeline(Array(41).fill(video)));
  assert.throws(() => newReelTimeline([]));
  assert.throws(() => newReelTimeline([asTimelineAsset(audio)!]));
});

const origin = 'https://studio.invalid';
const cookie = 'sb-db-auth-token=base64-' + Buffer.from(JSON.stringify({
  access_token: 'fixture', refresh_token: 'fixture', expires_at: Math.floor(Date.now() / 1000) + 3600,
})).toString('base64url');
function request(body?: object, route = '/reels', method = body ? 'POST' : 'GET') {
  return new NextRequest(origin + '/api/content-review' + route, {
    headers: { cookie, origin, 'content-type': 'application/json' },
    method, body: body && JSON.stringify(body),
  });
}
const draft = { title: '  Départ  ', assetIds: [first.id, third.id, first.id] };
const library = '/candidates/new/timeline/assets';
const ctx = { params: Promise.resolve({ id: 'new' }) };

function fixture(t: TestContext, storage=true) {
  Object.assign(process.env, {
    NEXT_PUBLIC_SUPABASE_URL: 'https://db.invalid', NEXT_PUBLIC_SUPABASE_ANON_KEY: 'test',
    SUPABASE_URL: 'https://db.invalid', SUPABASE_SERVICE_ROLE_KEY: 'test', ALLOWED_EMAILS: 'test@example.invalid',
  });
  const calls: { path: string; method: string; body: Record<string, unknown> }[] = [];
  let candidate: Record<string, unknown> | null = null;
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    const { pathname: path, searchParams } = new URL(input);
    if (path === '/auth/v1/user') {
      return Response.json({ id: randomUUID(), email: 'test@example.invalid', app_metadata: { apps: ['content'] } });
    }
    const method = init.method || 'GET';
    const body = init.body ? JSON.parse(String(init.body)) : {};
    calls.push({ path, method, body });
    if (path === '/rest/v1/content_assets') {
      const filter = searchParams.get('id');
      const rows = [third, first, second, audio, locked].filter(r => filter ? filter.includes(r.id) : r !== audio);
      return Response.json(rows);
    }
    if (path === '/rest/v1/post_candidates') {
      if (method === 'POST' || method === 'PATCH') candidate = { ...candidate, ...body };
      return Response.json(candidate ? [candidate] : []);
    }
    if (path === '/rest/v1/production_jobs' && method === 'PATCH') return Response.json([]);
    if (path === '/storage/v1/object/sign/asset-thumbnails') {
      if (!storage) return Response.json({message:'Preview storage unavailable'}, {status:503});
      return Response.json(body.paths.map((path:string) => ({
        path, error:null, signedURL:'/object/sign/asset-thumbnails/'+path+'?token=fixture',
      })));
    }
    throw new Error('Unexpected request');
  });
  return calls;
}

test('new Reel creation requires a session, same-origin JSON, valid title and eligible footage', async t => {
  const calls = fixture(t);
  assert.equal((await POST(new NextRequest(origin))).status, 401);
  const offsite = request(draft);
  offsite.headers.set('origin', 'https://other.invalid');
  assert.equal((await POST(offsite)).status, 403);
  const wrongType = request(draft);
  wrongType.headers.set('content-type', 'text/plain');
  assert.equal((await POST(wrongType)).status, 403);
  for (const invalid of [{ title: '   ' }, { title: 'x'.repeat(161) }, { assetIds: [] }, { assetIds: ['bad'] },
    { assetIds: Array(41).fill(first.id) }, { status: 'approved' }, { timeline: {} }]) {
    assert.equal((await POST(request({ ...draft, ...invalid }))).status, 400);
  }
  assert.equal(calls.length, 0);
  for (const id of [randomUUID(), locked.id, audio.id]) {
    assert.equal((await POST(request({ ...draft, assetIds: [first.id, id] }))).status, 422);
  }
  assert.ok(calls.every(c => c.method === 'GET'));
});

test('only authenticated asset search accepts the new placeholder, without exposing Drive IDs', async t => {
  const calls = fixture(t);
  assert.equal((await search(new NextRequest(origin), ctx)).status, 401);
  assert.equal((await search(request(undefined, library), { params: Promise.resolve({ id: 'bad' }) })).status, 400);
  assert.equal((await upload(request({}, library), ctx)).status, 400);
  const result = await search(request(undefined, library), ctx);
  assert.equal(result.status, 200);
  assert.deepEqual((await result.json()).items, [photo, video, short]);
  assert.deepEqual(calls.map(c => c.path), ['/rest/v1/content_assets']);
});

test('the picker signs only eligible sources and posters in one batch before a draft exists', async t=>{
  const calls=fixture(t);
  const preview=await search(request(undefined,library+'?previews=1'),ctx);
  assert.equal(preview.status,200);
  const {items,assets}=await preview.json();
  assert.deepEqual(items,[photo,video,short]);
  assert.deepEqual(Object.keys(assets.media), [first.id,second.id]);
  assert.deepEqual(Object.keys(assets.posters), [first.id,second.id]);
  assert.match(assets.media[second.id], /\.mp4\?token=fixture$/);
  assert.match(assets.posters[first.id], /\.webm\.jpg\?token=fixture$/);
  assert.ok(!JSON.stringify(assets).includes(first.drive_file_id));
  assert.deepEqual(calls.map(c=>c.path),['/rest/v1/content_assets','/storage/v1/object/sign/asset-thumbnails']);
  assert.equal((calls[1].body.paths as string[]).length,4);
});

test('a preview storage failure leaves all allowed originals selectable', async t=>{
  fixture(t,false);
  const preview=await search(request(undefined,library+'?previews=1'),ctx);
  assert.equal(preview.status,200);
  const {items,assets}=await preview.json();
  assert.deepEqual(items,[photo,video,short]);
  assert.deepEqual(assets?.media??{},{});
});

test('creation writes just one review draft and subsequent edits track the active media', async t => {
  const calls = fixture(t);
  const res = await POST(request(draft));
  assert.equal(res.status, 201);
  const response = await res.json();
  const { id } = response;
  assert.deepEqual(Object.keys(response), ['id']);
  assert.deepEqual(calls.map(c => [c.method, c.path]), [
    ['GET', '/rest/v1/content_assets'], ['POST', '/rest/v1/post_candidates'],
  ]);
  const saved = calls[1].body;
  assert.equal(saved.id, id);
  assert.equal(saved.title, 'Départ');
  assert.equal(saved.status, 'needs_review');
  assert.equal(saved.post_type, 'reel');
  assert.deepEqual(saved.source_asset_ids, [first.id, third.id]);
  assert.deepEqual(saved.source_drive_file_ids, [first.drive_file_id, third.drive_file_id]);
  const instructions = saved.reel_instructions as Record<string, unknown>;
  const expected = newReelTimeline([video, photo, video]);
  assert.deepEqual(instructions.timeline, expected);
  assert.deepEqual(instructions.timelineOriginal, expected);
  assert.equal(instructions.timelineEdited, true);
  assert.equal(instructions.origin, 'studio-editor');
  const update = { timelineRevision: instructions.timelineRevision, timeline: newReelTimeline([short]) };
  const result = await PATCH(request(update, '/candidates/' + id + '/timeline', 'PATCH'), {
    params: Promise.resolve({ id }),
  });
  assert.equal(result.status, 200);
  const state = await result.json();
  assert.deepEqual(state.timelineOriginal, expected);
  assert.deepEqual(state.candidate.source_asset_ids, [second.id]);
  assert.deepEqual(state.candidate.source_drive_file_ids, [second.drive_file_id]);
});
