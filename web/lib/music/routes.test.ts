import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { NextRequest } from 'next/server';

import { POST as catalog } from '../../app/api/content-review/music/route';
import { POST as soundtrack } from '../../app/api/content-review/weekly-reels/[id]/soundtrack/route';

const origin = 'https://studio.invalid';
const reel = { id: '9c43d368-a5ee-40ff-bed5-be9f83aa40cb', attempts: 2 };
const context = { params: Promise.resolve({ id: reel.id }) };
const actorId = 'c3ad3077-a462-410a-83fc-b85c25d1f58a';
const email = 'reviewer@example.invalid';
const session = { access_token: 'fixture', refresh_token: 'fixture', expires_at: Math.floor(Date.now() / 1000) + 3600 };
const cookie = 'sb-db-auth-token=base64-' + Buffer.from(JSON.stringify(session)).toString('base64url');
const instagram = { provider: 'instagram', id: '98765432101234567' };
const epidemic = { provider: 'epidemic', id: 'mock_track' };
const publication = {
  action: 'publish', attempts: 2, audioId: instagram.id, username: 'test.runner', caption: 'Test', confirm: true,
};

function request(path: string, body: object, headers: Record<string, string>) {
  return new NextRequest(origin + '/api/content-review/' + path, {
    method: 'POST', headers: { cookie, origin, 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

const music = (body: object, headers = {}) => catalog(request('music', body, headers));
const reelAudio = (body: object, headers = {}) =>
  soundtrack(request('weekly-reels/' + reel.id + '/soundtrack', body, headers), context);

function setup(t: TestContext) {
  const env = {
    NEXT_PUBLIC_SUPABASE_URL: 'https://db.invalid', NEXT_PUBLIC_SUPABASE_ANON_KEY: 'test',
    SUPABASE_URL: 'https://db.invalid', SUPABASE_SERVICE_ROLE_KEY: 'test', ALLOWED_EMAILS: email,
    EPIDEMIC_SOUND_API_KEY: 'test-key', INSTAGRAM_GRAPH_ACCESS_TOKEN: 'graph-secret',
    INSTAGRAM_GRAPH_API_VERSION: 'v25.0', INSTAGRAM_BUSINESS_ACCOUNT_ID: '12345',
  };
  for (const [name, value] of Object.entries(env)) {
    const previous = process.env[name];
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
    process.env[name] = value;
  }
  const state = { apps: ['content'], id: actorId, status: 'ready', withdrawn: false,
    selection: null as null | { provider: string; id: string; cueMs: number | null } };
  const db: { path: string; method: string; params: URLSearchParams; body?: object }[] = [];
  const external: { url: URL; method: string; headers: Headers; body?: BodyInit | null }[] = [];
  const track = { id: epidemic.id, title: 'Cadence' };
  const sound = { audio_id: instagram.id, title: 'Drive' };
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    const url = new URL(input);
    const { host, pathname: path, searchParams: params } = url;
    const method = init.method ?? 'GET';
    if (host !== 'db.invalid') {
      external.push({ url, method, headers: new Headers(init.headers), body: init.body });
      if (host === 'graph.facebook.com') {
        if (path === '/v25.0/ig_audio') return Response.json({ audio: [sound] });
        if (path === '/v25.0/' + instagram.id) return Response.json(sound);
      }
      if (host === 'api.epidemicsound.com') {
        if (path === '/v0/tracks/search') return Response.json({ tracks: [track] });
        if (path === '/v0/tracks/metadata') return Response.json([track]);
      }
      return new Response(null, { status: 403 });
    }
    if (path === '/auth/v1/user') {
      return Response.json({ id: state.id, email, app_metadata: { apps: state.apps } });
    }
    db.push({ path, method, params, body: init.body ? JSON.parse(String(init.body)) : undefined });
    const current = params.get('id') === 'eq.' + reel.id && params.get('attempts') === 'eq.2';
    switch (path) {
      case '/rest/v1/weekly_reel_reviews':
        return Response.json(!current || state.withdrawn ? [] :
          [{ ...reel, status: state.status, week_start: '2026-12-07' }]);
      case '/rest/v1/weekly_reel_drafts':
        return Response.json(current ? [{ asset_ids: ['clip-b', 'clip-c'] }] : []);
      case '/rest/v1/weekly_reel_videos':
        return Response.json([{ activity: 'bike', visual_summary: 'Intervals near PRIVATE_HOME / ' + email }]);
      case '/rest/v1/studio_music_favorites':
        return Response.json([]);
      case '/rest/v1/studio_music_picks':
        if (method === 'POST') {
          const pick = JSON.parse(String(init.body));
          state.selection = { provider: pick.provider, id: pick.track_id, cueMs: pick.cue_ms };
        } else if (method === 'DELETE') state.selection = null;
        return Response.json(method === 'GET' && state.selection ? [state.selection] : []);
      default: return new Response(null, { status: 403 });
    }
  });
  return { state, db, external };
}

test('music and soundtrack require an authenticated Studio user and same-origin JSON', async t => {
  const { state, db, external } = setup(t);
  for (const [headers, expected] of [
    [{ cookie: '' }, 401], [{ origin: '' }, 403], [{ origin: 'https://other.invalid' }, 403],
    [{ 'content-type': 'text/plain' }, 403],
  ] as const) {
    assert.equal((await music({ action: 'search', query: '', source: 'music' }, headers)).status, expected);
    assert.equal((await reelAudio({ action: 'clean', attempts: 2 }, headers)).status, expected);
  }
  state.apps = ['other'];
  assert.equal((await music({ action: 'library' })).status, 403);
  assert.equal((await reelAudio(publication)).status, 403);
  assert.deepEqual([...db, ...external], []);
});

test('rejects invalid IDs, forged actors, excessive durations and unsupported fields before any lookup', async t => {
  const { db, external } = setup(t);
  for (const input of [
    { action: 'refresh', track: { ...instagram, id: '1/media' } },
    { action: 'favorite', track: instagram, save: true, user_id: actorId },
    { action: 'select', track: { ...epidemic, previewUrl: 'https://other.invalid' }, reel },
    { action: 'select', track: instagram, reel: { ...reel, attempts: 0 } },
    { action: 'select', track: epidemic, cueMs: 0, reel },
    { action: 'select', track: null, cueMs: 1000, reel },
    ...[-1, 1.5, 600001, '123', null].map(cueMs => ({ action: 'select', track: instagram, cueMs, reel })),
    { action: 'compare', reel, instagramOnly: 'true' },
    { action: 'search', source: 'music', query: 'x'.repeat(201) },
    { action: 'preview', duration: 61, id: epidemic.id },
    { action: 'preview', duration: 15, id: '../stream' },
  ]) assert.equal((await music(input)).status, 400);
  assert.deepEqual([...db, ...external], []);
});

test('favorites and picks belong to the authenticated actor and specific revision, without stream or publish calls', async t => {
  const { state, db, external } = setup(t);
  const favorite = { action: 'favorite', track: instagram, save: true };
  for (const input of [
    favorite, { ...favorite, save: false },
    { action: 'select', track: instagram, reel }, { action: 'select', track: epidemic, reel },
    { action: 'select', track: null, reel },
  ]) assert.equal((await music(input)).status, 200);
  const saved = db.filter(call => call.method === 'POST');
  assert.deepEqual(saved.map(call => call.body), [
    { user_id: actorId, provider: 'instagram', track_id: instagram.id },
    ...[instagram, epidemic].map(track => ({
      user_id: actorId, provider: track.provider, track_id: track.id, reel_id: reel.id, attempts: 2, cue_ms: null,
    })),
  ]);
  assert.deepEqual(db.filter(call => call.method === 'DELETE').map(call => Object.fromEntries(call.params)), [
    { user_id: 'eq.' + actorId, provider: 'eq.instagram', track_id: 'eq.' + instagram.id },
    { user_id: 'eq.' + actorId, reel_id: 'eq.' + reel.id, attempts: 'eq.2' },
  ]);
  state.id = '0b445885-a782-42ca-9ccc-bffa214c96e3';
  const library = await music({ action: 'library', reel });
  assert.equal(library.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(await library.json(), { favorites: [], selection: null, owner: false, epidemic: true });
  const reads = db.filter(call => call.method === 'GET' && call.path.includes('studio_music_'));
  assert.equal(reads.length, 2);
  assert.ok(reads.every(call => call.params.get('user_id') === 'eq.' + state.id));
  const picks = reads.find(call => call.path.endsWith('_picks'))!;
  assert.equal(picks.params.get('reel_id'), 'eq.' + reel.id);
  assert.equal(picks.params.get('attempts'), 'eq.2');
  assert.deepEqual(external.map(call => [call.method, call.url.pathname]), [
    ['GET', '/v25.0/' + instagram.id], ['GET', '/v0/tracks/metadata'],
  ]);
});

test('Instagram cues round-trip in milliseconds and a normal selection resets the cue', async t => {
  const { db } = setup(t);
  for (const cueMs of [0, 15311, 600000, undefined]) {
    assert.equal((await music({ action: 'select', track: instagram, reel, cueMs })).status, 200);
    const data = await (await music({ action: 'library', reel })).json();
    assert.deepEqual(data.selection, { ...instagram, cueMs: cueMs ?? null });
  }
  const reads = db.filter(call => call.method === 'GET' && call.path.endsWith('_picks'));
  assert.equal(reads.length, 4);
  assert.ok(reads.every(call => call.params.get('select')?.includes('cueMs:cue_ms')));
});

test('matching restricts sources to the rendered clips and sends only a controlled brief and pseudonymous identity', async t => {
  const { db, external } = setup(t);
  const res = await music({ action: 'match', reel });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.tracks[0].id, epidemic.id);
  const videos = db.find(call => call.path.endsWith('_videos'))!;
  assert.equal(videos.params.get('id'), 'in.(clip-b,clip-c)');
  assert.equal(videos.params.get('week_start'), 'eq.2026-12-07');
  assert.equal(external.length, 1);
  const [{ method, url, headers, body }] = external;
  assert.equal(method, 'GET');
  assert.equal(url.pathname, '/v0/tracks/search');
  assert.equal(url.searchParams.get('term'), data.brief.query);
  assert.match(data.brief.query, /drum and bass.*cycling/i);
  assert.match(headers.get('x-partner-user-id')!, /^[a-f0-9]{64}$/);
  const forwarded = JSON.stringify([Object.fromEntries(url.searchParams), Object.fromEntries(headers), body, data]);
  for (const secret of ['PRIVATE_HOME', email, actorId, reel.id, 'clip-b']) assert.ok(!forwarded.includes(secret));
});

test('withdrawn or changed Reels cannot trigger matching, account access, export or selection', async t => {
  const { state, db, external } = setup(t);
  state.apps = ['*'];
  for (const attempts of [1, 2]) {
    state.withdrawn = attempts === 2;
    for (const action of ['compare', 'match', 'library', 'select']) {
      const res = await music({ action, reel: { ...reel, attempts }, ...(action === 'select' && { track: instagram }) });
      assert.equal(res.status, 400);
    }
    assert.equal((await reelAudio({ action: 'clean', attempts })).status, 400);
    assert.equal((await reelAudio({ action: 'account', attempts })).ok, false);
  }
  state.withdrawn = false;
  state.status = 'shared';
  assert.equal((await music({ action: 'select', track: instagram, reel })).status, 409);
  assert.ok(db.every(call => call.path.endsWith('_reviews') && call.method === 'GET'));
  assert.deepEqual(external, []);
});

test('publication requires an owner, explicit confirmation and a current review', async t => {
  const { state, db, external } = setup(t);
  assert.equal((await reelAudio(publication)).status, 403);
  assert.equal((await reelAudio({ action: 'account', attempts: 2 })).status, 403);
  state.apps = ['*'];
  for (const change of [{ confirm: undefined }, { confirm: false }, { actor: actorId }, { audioId: '../media' }]) {
    assert.equal((await reelAudio({ ...publication, ...change })).status, 400);
  }
  assert.equal((await reelAudio(publication, { origin: 'https://other.invalid' })).status, 403);
  assert.equal(db.length, 0);
  const res = await reelAudio({ ...publication, attempts: 1 });
  assert.equal((await res.json()).state, 'failed');
  assert.ok(db.every(call => call.method === 'GET'));
  assert.deepEqual(external, []);
});

test('no Epidemic key disables that source while Instagram trends and saved tracks remain available', async t => {
  const { external } = setup(t);
  delete process.env.EPIDEMIC_SOUND_API_KEY;
  const library = await music({ action: 'library' });
  assert.equal((await library.json()).epidemic, false);
  for (const input of [
    { action: 'search', source: 'epidemic', query: '' },
    { action: 'preview', id: epidemic.id, duration: 15 },
    { action: 'match', source: 'epidemic', reel },
  ]) {
    const res = await music(input);
    assert.equal(res.status, 503);
    assert.equal((await res.json()).code, 'unconfigured');
  }
  const trends = await music({ action: 'search', source: 'music', query: '' });
  assert.equal((await trends.json()).tracks[0].id, instagram.id);
  assert.deepEqual(external.map(call => [call.method, call.url.pathname]), [['GET', '/v25.0/ig_audio']]);
  const matched = await (await music({ action: 'match', reel })).json();
  assert.equal(matched.provider, 'instagram');
  assert.deepEqual(matched.tracks[0].tags, ['Trending']);
  assert.equal(external[1].url.searchParams.get('search_query'), 'drum and bass');
  assert.ok(!external[2].url.searchParams.has('search_query'));
});

test('comparison reads only eligible clips, tolerates link-only results and never publishes, saves or streams', async t => {
  const { db, external } = setup(t);
  const res = await music({ action: 'compare', reel });
  const data = await res.json();
  assert.equal(data.epidemic.tracks[0].id, epidemic.id);
  assert.deepEqual(data.instagram.tracks, []);
  assert.ok(db.every(call => call.method === 'GET'));
  assert.ok(external.every(call => call.method === 'GET' && !/stream|publish|analytics|download/.test(call.url.pathname)));
  assert.equal((await music({ action: 'compare', reel, refs: { instagram: ['../media'], epidemic: [] } })).status, 400);
  assert.equal((await music({ action: 'compare', reel }, { origin: '' })).status, 403);
});

test('Instagram-only requests skip Epidemic even if a comparison link has pinned Epidemic IDs', async t => {
  const { external } = setup(t);
  const res = await music({ action: 'compare', reel, instagramOnly: true,
    refs: { instagram: [], epidemic: [epidemic.id] } });
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).epidemic, { tracks: [] });
  assert.ok(external.length > 0 && external.every(call => call.url.host === 'graph.facebook.com'));
});
