import { strict as assert } from 'node:assert';
import { test, type TestContext } from 'node:test';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import ffmpegStatic from 'ffmpeg-static';
import type { SupabaseClient } from '@supabase/supabase-js';
import { NextRequest } from 'next/server';
import { copySelection, pasteSelection } from '@fr94/reel-clipboard';
import { DEFAULT_GRADIENT } from '@fr94/reel-gradient';
import { baseSequenceKey, splitSelection } from '@fr94/reel-timeline';

import { GET, PATCH } from '../app/api/content-review/candidates/[id]/timeline/route';
import { GET as search } from '../app/api/content-review/candidates/[id]/timeline/assets/route';
import { POST as render } from '../app/api/content-review/candidates/[id]/render-reel/route';
import { GET as download } from '../app/api/content-review/production-jobs/by-candidate/[candidateId]/download/route';
import { PATCH as decide } from '../app/api/content-review/candidates/[id]/route';
import { asTimelineAsset, validateTimelineAssets, type TimelineAsset } from './timeline-assets';
import { encodeTimelineAudio, MAX_AUDIO_BYTES } from './timeline-audio';
import { fromOriginalSources, timelineLock, timelineState } from './timeline-server';
import { withDeadline } from './timeline-playback';

const videoId = randomUUID();
const v = {
  id: videoId, drive_file_id: 'a', status: 'processed', original_filename: 'First shot.mp4',
  duration_seconds: '8.166666', mime_type: 'video/mp4', candidate_eligibility: 'manual_only',
};
const video = asTimelineAsset(v)!;
const assets = new Map<string, TimelineAsset>([[videoId, video]]);
const unlocked = { status: 'needs_review', publishing_job_id: null, ready_to_publish_at: null };

test('only editable reviews can change their cut', () => {
  assert.equal(timelineLock(unlocked), null);
  assert.equal(timelineLock({ ...unlocked, status: 'needs_rewrite' }), null);
  for (const status of ['approved', 'posted', 'publishing', 'ready_to_publish']) {
    assert.ok(timelineLock({ ...unlocked, status }));
  }
  assert.ok(timelineLock({ ...unlocked, publishing_job_id: randomUUID() }));
  assert.ok(timelineLock({ ...unlocked, ready_to_publish_at: new Date().toISOString() }));
});

test('rejects locked, stale, excluded and unsupported assets', () => {
  assert.equal(video.sourceFrames, 245);
  for (const patch of [
    { status: 'new' }, { hard_locked: true }, { candidate_eligibility: 'excluded' },
    { usage_status: 'archived' }, { candidate_eligibility: 'stale' }, { drive_file_id: null },
    { mime_type: 'image/svg+xml' }, { duration_seconds: 0 }, { duration_seconds: null },
  ]) assert.equal(asTimelineAsset({ ...v, ...patch }), null);
});

test('single MP4 starts as a clip with no added title; repeated trims stay distinct', () => {
  const single = fromOriginalSources({}, [videoId], assets);
  assert.equal(single.clips.length, 1);
  assert.equal(single.clips[0].outFrame, 245);
  assert.equal(single.clips[0].overlays.length, 0);
  const converted = fromOriginalSources({
    version: 'clips-v1',
    clips: [
      { asset_id: videoId, start_sec: 1.1, end_sec: 4.1 },
      { asset_id: videoId, start_sec: 5, end_sec: 7 },
    ],
    overlay_lines: ['Dordogne'],
    timed_overlay_cues: [{ start_sec: 2, end_sec: 4, text: 'Dénia' }],
  }, [videoId], assets);
  const [a, b] = converted.clips;
  assert.notEqual(a.id, b.id);
  assert.deepEqual([a.inFrame, a.outFrame, b.inFrame, b.outFrame], [33, 123, 150, 210]);
  assert.deepEqual(a.overlays.map(o => [o.start, o.end]), [[0, 60], [60, 90]]);
  assert.deepEqual(b.overlays.map(o => [o.start, o.end]), [[0, 30]]);
  validateTimelineAssets(converted, assets);
});

test('source validation checks image and audio type as well as authoritative file lengths', () => {
  const t = fromOriginalSources({}, [videoId], assets);
  const png = asTimelineAsset({ ...v, id: randomUUID(), mime_type: 'image/png', duration_seconds: null })!;
  const wav = asTimelineAsset({ ...v, id: randomUUID(), mime_type: 'audio/wav' })!;
  const map = new Map(assets);
  t.clips[0].overlays.push({
    kind: 'graphic', id: 'brand', color: '#ffffff', assetId: png.assetId, text: '', y: 960, size: 76,
    start: 0, end: 120,
  });
  assert.throws(() => validateTimelineAssets(t, map), /unavailable/);
  t.layers = t.clips[0].overlays.splice(0);
  assert.throws(() => validateTimelineAssets(t, map), /unavailable/);
  map.set(png.assetId, video);
  assert.throws(() => validateTimelineAssets(t, map), /wrong type/);
  map.set(png.assetId, png);
  map.set(wav.assetId, wav);
  t.audio.push({ id: 'track', assetId: wav.assetId, name: wav.name, sourceFrames: 245,
    start: 30, end: 200, inFrame: 60, volume: 0.5 });
  validateTimelineAssets(t, map);
  t.audio[0].inFrame = 100;
  assert.throws(() => validateTimelineAssets(t, map), /length changed/);
  t.audio[0].inFrame = 0;
  t.clips[0].sourceFrames = 250;
  assert.throws(() => validateTimelineAssets(t, map), /length changed/);
});

test('saved timelines retain a separate original and exact revision', async () => {
  const original = fromOriginalSources({}, [videoId], assets);
  const timeline = structuredClone(original);
  timeline.clips[0].outFrame = 190;
  const timelineRevision = randomUUID();
  const state = await timelineState({} as SupabaseClient, {
    ...unlocked, post_type: 'reel', id: randomUUID(), updated_at: '', source_asset_ids: [videoId],
    reel_instructions: { timeline, timelineOriginal: original, timelineRevision, timelineEdited: true },
  });
  assert.equal(state.timelineOriginal.clips[0].outFrame, 245);
  assert.equal(state.timeline.clips[0].outFrame, 190);
  assert.equal(state.timelineRevision, timelineRevision);
  assert.equal(state.timelineEdited, true);
});

test('audio upload validates bytes, enforces size, and produces a seekable AAC asset', async () => {
  const wav = execFileSync(process.env.FFMPEG_PATH || ffmpegStatic || 'ffmpeg', [
    '-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-t', '1.1', '-f', 'wav', 'pipe:1',
  ]);
  // A non-seekable pipe leaves the RIFF and data lengths unspecified.
  const data = wav.indexOf('data');
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.writeUInt32LE(wav.length - data - 8, data + 4);
  const encoded = await encodeTimelineAudio('étape.wav', wav);
  assert.equal(encoded.name, 'étape.m4a');
  assert.equal(encoded.frames, 33);
  assert.equal(encoded.bytes.subarray(4, 8).toString(), 'ftyp');
  await assert.rejects(encodeTimelineAudio('fake.mp3', Buffer.from('not an audio stream')));
  await assert.rejects(encodeTimelineAudio('audio.wav', Buffer.alloc(MAX_AUDIO_BYTES + 1)));
});

const id = randomUUID();
const ctx = { params: Promise.resolve({ id, candidateId: id }) };
const origin = 'https://studio.invalid';
const cookie = 'sb-db-auth-token=base64-' + Buffer.from(JSON.stringify({
  access_token: 'fixture', refresh_token: 'fixture', expires_at: Math.floor(Date.now() / 1000) + 3600,
})).toString('base64url');

function request(body?: object, method = body ? 'PATCH' : 'GET', path = '/timeline') {
  return new NextRequest(origin + '/api/content-review/candidates/' + id + path, {
    headers: { cookie, origin, 'content-type': 'application/json' },
    method, body: body && JSON.stringify(body),
  });
}

function fixture(t: TestContext, extraSources: (typeof v)[] = []) {
  Object.assign(process.env, {
    NEXT_PUBLIC_SUPABASE_URL: 'https://db.invalid', NEXT_PUBLIC_SUPABASE_ANON_KEY: 'test',
    SUPABASE_URL: 'https://db.invalid', SUPABASE_SERVICE_ROLE_KEY: 'test', ALLOWED_EMAILS: 'test@example.invalid',
    GH_DISPATCH_TOKEN: 'test', GH_REPOSITORY: 'test/test',
  });
  const timeline = fromOriginalSources({}, [videoId], assets);
  const row = {
    ...unlocked, id, title: 'Reel', post_type: 'reel', source_asset_ids: [videoId], updated_at: '2026-12-30T00:00:00Z',
    reel_instructions: { timeline, timelineRevision: randomUUID(), timelineEdited: false, note: 'preserve' },
  };
  const job = {
    production_type: 'reel', status: 'produced', output_video_url: 'https://media.invalid/export.mp4',
    reel_specification: { ...row.reel_instructions }, render_strategy: 'ffmpeg-timeline-v1',
  };
  const calls: { path: string; query: URLSearchParams; method: string; body: Record<string, unknown> }[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    const { host, pathname: path, searchParams: query } = new URL(input);
    if (path === '/auth/v1/user') {
      return Response.json({ id, email: 'test@example.invalid', app_metadata: { apps: ['content'] } });
    }
    const method = init.method || 'GET';
    const body = init.body ? JSON.parse(String(init.body)) : {};
    calls.push({ path, query, method, body });
    if (host === 'api.github.com') return new Response(null, { status: 204 });
    if (path === '/rest/v1/post_candidates') return Response.json([{ ...row, ...body }]);
    if (path === '/rest/v1/content_assets') return Response.json([v, ...extraSources]);
    if (path === '/rest/v1/production_jobs') return Response.json([job]);
    if (path === '/storage/v1/object/sign/asset-thumbnails') {
      return Response.json(body.paths.map((path:string) => path.endsWith('.jpg')
        ? { path, error: 'Object not found', signedURL: null }
        : { path, error: null, signedURL: '/object/sign/asset-thumbnails/' + path + '?token=test' }));
    }
    throw new Error('Unexpected request');
  });
  return { calls, row, job, timeline, timelineRevision: row.reel_instructions.timelineRevision };
}

test('timeline reads require a session, reject cross-origin writes, and search hides Drive identifiers', async t => {
  const { calls, timeline, timelineRevision } = fixture(t);
  assert.equal((await GET(new NextRequest(origin), ctx)).status, 401);
  const offsite = request({ timeline, timelineRevision });
  offsite.headers.set('origin', 'https://other.invalid');
  assert.equal((await PATCH(offsite, ctx)).status, 403);
  assert.equal(calls.length, 0);
  const state = await (await GET(request(), ctx)).json();
  assert.equal(state.timelineRevision, timelineRevision);
  const results = await search(request(undefined, 'GET', '/timeline/assets?type=video&q=shot'), ctx);
  assert.deepEqual((await results.json()).items, [video]);
  assert.equal(calls.at(-1)?.query.get('media_type'), 'eq.video');
});

test('editor boots with one matching export, and signs only current media in a single batch', async t => {
  const { calls, job, timelineRevision } = fixture(t, [{...v,id:randomUUID()}]);
  const state = await (await GET(request(),ctx)).json();
  assert.equal(state.title, 'Reel');
  assert.equal(state.job.output_video_url, job.output_video_url);
  assert.deepEqual(state.job.reel_specification, {timelineRevision});
  const signing = calls.filter(c => c.path.includes('/object/sign/'));
  assert.equal(signing.length, 1);
  assert.equal((signing[0].body.paths as string[]).length, 2);
  assert.deepEqual(Object.keys(state.assets.media), [videoId]);
  assert.match(state.assets.media[videoId], /reel-preview\/v1\/.*\.mp4\?token=test$/);
  assert.deepEqual(state.assets.posters, {});
  assert.ok(!JSON.stringify(state).includes('drive_file_id'));
  const refresh=await GET(request(undefined,'GET','/timeline?previews=1'),ctx);
  assert.deepEqual(await refresh.json(),state.assets);
  job.render_strategy = 'legacy';
  assert.equal((await (await GET(request(),ctx)).json()).job, null);
  job.render_strategy = 'ffmpeg-timeline-v1';
  job.reel_specification.timelineRevision = randomUUID();
  assert.equal((await (await GET(request(),ctx)).json()).job, null);
});

test('the editor can use the original when an optional preview lookup fails or stalls', async () => {
  assert.equal(await withDeadline(Promise.reject(new Error('unavailable')), 'original'), 'original');
  assert.equal(await withDeadline(new Promise<string>(()=>{}), 'original', 5), 'original');
});

test('a continuous video preview follows exact trims but keeps overlay and appearance edits live', async t=>{
  const {timeline,calls}=fixture(t);
  timeline.clips=[0,24,48].map(start=>({...timeline.clips[0],id:'cut-'+start,
    volume:0,inFrame:start,outFrame:start+24}));
  const state=await (await GET(request(),ctx)).json();
  const base=state.assets.base;
  assert.equal(base.key,baseSequenceKey(timeline));
  assert.match(base.url,/reel-base\/v1\/.*\.mp4\?token=test$/);
  assert.equal(calls.filter(c=>c.path.includes('/object/sign/')).length,1);
  const changed=structuredClone(timeline);
  changed.clips[0].transform={x:275,y:650,fit:'cover',scale:1.75,opacity:0.4};
  changed.clips[1].overlays=[{id:'title',kind:'text',text:'Titre',start:2,end:15,y:980,size:72,color:'#ffffee'}];
  assert.equal(baseSequenceKey(changed),base.key);
  changed.clips.reverse();
  assert.notEqual(baseSequenceKey(changed),base.key);
  changed.clips.reverse();
  changed.clips[1].inFrame++;
  assert.notEqual(baseSequenceKey(changed),base.key);
  changed.clips[1].inFrame--;
  changed.clips[1].volume=0.25;
  assert.equal(baseSequenceKey(changed),null);
  changed.clips[1].volume=0;
  changed.clips[0].transform!.fit='contain';
  assert.equal(baseSequenceKey(changed),null);
});

test('a save compares the current revision, keeps original sources, and invalidates the old export', async t => {
  const { calls, row, timeline, timelineRevision } = fixture(t);
  const stale = await PATCH(request({ timeline, timelineRevision: randomUUID() }), ctx);
  assert.equal(stale.status, 409);
  row.status = 'approved';
  assert.equal((await PATCH(request({ timeline, timelineRevision }), ctx)).status, 409);
  row.status = 'needs_review';
  assert.ok(calls.every(c => c.method === 'GET'));
  const cut = structuredClone(timeline);
  cut.clips[0].inFrame = 15;
  const result = await PATCH(request({ timeline: cut, timelineRevision }), ctx);
  assert.equal(result.status, 200);
  const state = await result.json();
  assert.notEqual(state.timelineRevision, timelineRevision);
  assert.equal(state.timelineEdited, true);
  assert.equal(state.candidate.reel_instructions.note, 'preserve');
  assert.deepEqual(state.timelineOriginal, timeline);
  const [save, clear] = calls.filter(c => c.method === 'PATCH');
  assert.equal(save.path, '/rest/v1/post_candidates');
  assert.equal(save.query.get('updated_at'), 'eq.' + row.updated_at);
  assert.equal(save.query.get('reel_instructions->>timelineRevision'), 'eq.' + timelineRevision);
  assert.equal(save.query.get('publishing_job_id'), 'is.null');
  assert.equal(save.body.source_asset_ids, undefined);
  assert.equal(clear.path, '/rest/v1/production_jobs');
  assert.ok(clear.query.get('or')?.includes(timelineRevision));
  assert.equal(clear.body.output_video_url, null);
});

test('saving and reopening a Reel retains the styled title across cuts and both audio parts', async t => {
  const sound = { ...v, id: randomUUID(), mime_type:'audio/mp4', original_filename:'Sound.m4a' };
  const { row, timeline, timelineRevision } = fixture(t,[sound]);
  const edit = splitSelection(timeline,timeline.clips[0].id,90).timeline;
  edit.layers = [{ id:'title', kind:'text', text:'Étape 1', start:63, end:127,
    y:980, size:72, font:'outfit', weight:800, italic:true, letterSpacing:2.5, lineHeight:1.25,
    color:'#ffffee', outline:'#111111', outlineWidth:3,
    background:'#112244', backgroundOpacity:0.65 }];
  edit.audio = [{ id:'sound', assetId:sound.id, name:'Sound', sourceFrames:245,
    start:0, end:210, inFrame:30, volume:0.8 }];
  const cut = splitSelection(edit,'sound',121).timeline;
  const result = await PATCH(request({timeline:cut,timelineRevision}),ctx);
  assert.equal(result.status,200);
  const saved = await result.json();
  Object.assign(row,saved.candidate);
  const reopened = await (await GET(request(),ctx)).json();
  assert.deepEqual(reopened.timeline,cut);
  assert.deepEqual(reopened.timelineOriginal,timeline);
  assert.equal(reopened.timelineRevision,saved.timelineRevision);
});

test('pasted captions, gradients and logos survive save, reopen and render dispatch', async t => {
  const png = { ...v, id:randomUUID(), mime_type:'image/png', original_filename:'Logo.png' };
  const { calls, row, timeline, timelineRevision } = fixture(t,[png]);
  let edit = splitSelection(timeline,timeline.clips[0].id,90).timeline;
  const cue = { start:0,end:45,size:72,color:'#ffffee',y:1300 };
  edit.layers = [
    { ...cue,id:'caption',kind:'text',text:'La dernière ligne droite avant le départ',wrap:true,boxWidth:670 },
    { ...cue,id:'logo',kind:'graphic',text:'Logo',assetId:png.id,imageBox:{width:240,x:840,y:185,opacity:0.82} },
    { ...cue,id:'fade',kind:'gradient',text:'',gradient:{...DEFAULT_GRADIENT,from:'#122041',extent:80} },
  ];
  for (const layer of edit.layers) {
    const copy = copySelection(edit,layer.id);
    assert.ok(copy);
    edit = pasteSelection(edit,copy,75,()=>layer.id+'-2').timeline;
  }
  const result = await PATCH(request({timeline:edit,timelineRevision}),ctx);
  assert.equal(result.status,200);
  const saved = await result.json();
  Object.assign(row,saved.candidate);
  const reopened = await (await GET(request(),ctx)).json();
  assert.deepEqual(reopened.timeline,edit);
  assert.deepEqual(reopened.timelineOriginal,timeline);
  assert.equal(reopened.timelineRevision,saved.timelineRevision);
  const response = await render(request({timelineRevision:saved.timelineRevision},'POST'),ctx);
  assert.equal((await response.json()).dispatched,true);
  const queued = calls.find(c=>c.path==='/rest/v1/production_jobs' && c.method==='POST');
  assert.deepEqual(queued?.body.reel_specification,saved.candidate.reel_instructions);
});

test('invalid paint, text bounds and non-image logo sources are rejected before writing', async t => {
  const { calls, timeline, timelineRevision } = fixture(t);
  const cue = { id:'layer',text:'Titre',start:0,end:120,size:72,color:'#ffffee',y:1300 };
  for (const patch of [
    { kind:'gradient',gradient:{...DEFAULT_GRADIENT,fromOpacity:1.2} },
    { kind:'text',wrap:true,boxWidth:0 },
    { kind:'graphic',assetId:videoId,imageBox:{width:240,x:540,y:200,opacity:1} },
  ]) {
    const edit = {...timeline,layers:[{...cue,...patch}]};
    assert.equal((await PATCH(request({timeline:edit,timelineRevision}),ctx)).status,422);
  }
  assert.ok(calls.every(c=>c.method==='GET'));
});

test('rendering queues the exact saved cut and refuses stale downloads or output from older workers', async t => {
  const { calls, row, job, timelineRevision } = fixture(t);
  assert.equal((await render(request({ timelineRevision: randomUUID() }, 'POST'), ctx)).status, 409);
  assert.ok(calls.every(c => c.method === 'GET'));
  const response = await render(request({ timelineRevision }, 'POST'), ctx);
  assert.equal((await response.json()).dispatched, true);
  const queued = calls.find(c => c.path === '/rest/v1/production_jobs' && c.method === 'POST');
  assert.deepEqual(queued?.body.instructions, row.reel_instructions);
  assert.deepEqual(queued?.body.reel_specification, row.reel_instructions);
  assert.equal((await download(request(), ctx)).status, 302);
  job.reel_specification.timelineRevision = randomUUID();
  assert.equal((await download(request(), ctx)).status, 404);
  job.reel_specification.timelineRevision = timelineRevision;
  job.render_strategy = 'legacy';
  assert.equal((await download(request(), ctx)).status, 404);
});

test('a failed dispatch leaves a retryable job without touching any worker already rendering', async t => {
  const { calls, timelineRevision } = fixture(t);
  delete process.env.GH_DISPATCH_TOKEN;
  const response = await render(request({ timelineRevision }, 'POST'), ctx);
  assert.equal((await response.json()).dispatched, false);
  const failed = calls.find(c => c.path === '/rest/v1/production_jobs' && c.method === 'PATCH');
  assert.equal(failed?.body.status, 'failed');
  assert.equal(failed?.query.get('status'), 'eq.queued');
  assert.equal(failed?.query.get('reel_specification->>timelineRevision'), 'eq.' + timelineRevision);
});

test('approval cannot reserve an edited Reel against an earlier render', async t => {
  const { calls, row } = fixture(t);
  row.reel_instructions.timelineEdited = true;
  row.reel_instructions.timelineRevision = randomUUID();
  const response = await decide(request({ status: 'approved' }, 'PATCH', ''), ctx);
  assert.equal(response.status, 409);
  assert.match((await response.json()).error, /Render your latest edit/);
  assert.ok(calls.every(c => c.method === 'GET'));
});
