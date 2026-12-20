import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { NextRequest } from 'next/server';

import { GET as list } from '../app/api/content-review/weekly-reels/route';
import { GET as choices, POST as renderStory } from '../app/api/content-review/stories/[id]/options/route';
import { GET as detail, PATCH, POST as recut } from '../app/api/content-review/weekly-reels/[id]/route';
import { GET as media } from '../app/api/content-review/weekly-reels/[id]/media/route';
import { config, middleware } from '../middleware';

const id = '9c43d368-a5ee-40ff-bed5-be9f83aa40cb';
const alt = '241d210c-456c-4427-94a4-b94b49415ca0';
const ctx = { params: Promise.resolve({ id }) };
const url = 'https://studio.invalid/api/content-review/weekly-reels/' + id;
const session = { access_token: 'fixture', refresh_token: 'fixture', expires_at: Math.floor(Date.now() / 1000) + 3600 };
const cookie = 'sb-db-auth-token=base64-' + Buffer.from(JSON.stringify(session)).toString('base64url');

function request(path = '', body?: object) {
  return new NextRequest(url + path, {
    headers: { cookie, 'content-type': 'application/json' },
    method: body ? 'PATCH' : 'GET', body: body && JSON.stringify(body),
  });
}

function setup(t: TestContext, options: { apps?: string[]; withdrawn?: boolean; conflict?: boolean; rendering?: boolean } = {}) {
  Object.assign(process.env, {
    NEXT_PUBLIC_SUPABASE_URL: 'https://db.invalid', NEXT_PUBLIC_SUPABASE_ANON_KEY: 'test',
    SUPABASE_URL: 'https://db.invalid', SUPABASE_SERVICE_ROLE_KEY: 'test', ALLOWED_EMAILS: 'test@example.invalid',
  });
  const calls: string[] = [];
  let status = 'ready';
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    const { host, pathname, searchParams } = new URL(input);
    assert.equal(host, 'db.invalid');
    if (pathname === '/auth/v1/user') {
      return Response.json({ id, email: 'test@example.invalid', app_metadata: { apps: options.apps ?? ['content'] } });
    }
    calls.push(pathname);
    if (pathname === '/rest/v1/weekly_reel_reviews') {
      assert.doesNotMatch(searchParams.get('select')!, /drive|asset|folder|object|\*/);
      assert.equal(searchParams.get('status'), 'in.(ready,shared,dismissed)');
      if (!searchParams.has('id')) assert.equal(searchParams.get('order'), 'week_start.desc');
      else assert.equal(searchParams.get('id'), 'eq.' + id);
      const old = searchParams.has('attempts') && searchParams.get('attempts') !== 'eq.2';
      return Response.json(options.withdrawn || old ? [] : [{ id, status, attempts: 2, week_start: '2026-12-07', week_number: 50 }]);
    }
    if (pathname === '/rest/v1/weekly_reel_drafts' && init.method === 'GET') {
      assert.equal(searchParams.get('select'),'id');
      assert.equal(searchParams.get('status'),'eq.rendering');
      assert.equal(searchParams.get('remix'),'gt.0');
      return Response.json(options.rendering ? [{id}] : []);
    }
    if (pathname === '/rest/v1/strava_story_options') {
      assert.equal(searchParams.get('id'),'eq.' + id);
      assert.equal(searchParams.get('limit'),'3');
      assert.doesNotMatch(searchParams.get('select')!, /drive|file_id|folder|object|\*/);
      return Response.json([
        {asset_id:id, drive_file_id:'private-file', selected:true, media_type:'image', attempts:2,preview_id:id},
        {asset_id:alt, selected:false, media_type:'video',attempts:2,preview_id:alt},
      ]);
    }
    const body = JSON.parse(String(init.body));
    if (pathname === '/storage/v1/object/sign/strava-stories/' + alt + '.mp4') {
      assert.equal(body.expiresIn, 600);
      return Response.json({signedURL:'/object/sign/strava-stories/private.mp4?token=short'});
    }
    if (pathname === '/rest/v1/rpc/request_story_render' && body.p_action === 'select') {
      assert.equal(body.p_asset,alt);
      return Response.json(body.p_attempts === 2 && body.p_preview === alt);
    }
    if (pathname === '/rest/v1/rpc/request_weekly_remix' || pathname === '/rest/v1/rpc/request_story_render') {
      assert.equal(body.p_id,id);
      return Response.json(body.p_attempts === 2);
    }
    if (pathname === '/rest/v1/weekly_reel_drafts') {
      assert.equal(init.method, 'PATCH');
      assert.equal(searchParams.get('id'), 'eq.' + id);
      assert.equal(searchParams.get('status'), 'eq.' + status);
      assert.equal(searchParams.get('attempts'), 'eq.2');
      assert.deepEqual(Object.keys(body).sort(), ['reviewed_at', 'status']);
      if (options.conflict) return Response.json([]);
      status = body.status;
      return Response.json([{ id }]);
    }
    assert.equal(pathname, '/storage/v1/object/sign/weekly-reels/' + id + '-2.mp4');
    assert.equal(body.expiresIn, 600);
    return Response.json({ signedURL: '/object/sign/weekly-reels/test.mp4?token=short' });
  });
  return calls;
}

test('the queue and notification link require a Studio session', async t => {
  const calls = setup(t, { apps: ['other'] });
  assert.ok(config.matcher.includes('/content/weekly-reels/:path*'));
  assert.ok(config.matcher.includes('/api/content-review/:path*'));
  const page = '/content/weekly-reels/' + id;
  const redirect = await middleware(new NextRequest('https://studio.invalid' + page));
  assert.equal(new URL(redirect.headers.get('location')!).searchParams.get('next'), page);
  for (const [req, expected] of [
    [new NextRequest(url), 401], [new NextRequest(url, { headers: { cookie: 'sb-db-auth-token=fake' } }), 401],
    [request(), 403],
  ] as const) {
    for (const res of await Promise.all([list(req), detail(req, ctx), media(req, ctx), PATCH(req, ctx)])) {
      assert.equal(res.status, expected);
    }
  }
  assert.deepEqual(calls, []);
});

test('missing, old or invalid preview versions cannot request a signature', async t => {
  const calls = setup(t);
  for (const version of ['', '0', '-1', '1.mp4']) {
    assert.equal((await media(request('/media?v=' + version), ctx)).status, 400);
  }
  assert.equal((await media(request('/media?v=2'), { params: Promise.resolve({ id: '../bad' }) })).status, 400);
  assert.equal((await media(request('/media?v=1'), ctx)).status, 404);
  assert.deepEqual(calls, ['/rest/v1/weekly_reel_reviews']);
});

test('withdrawn weekly Reels are inaccessible, including direct download and checklist actions', async t => {
  const calls = setup(t, { withdrawn: true });
  assert.deepEqual(await (await list(request())).json(), { items: [] });
  assert.equal((await detail(request(), ctx)).status, 404);
  assert.equal((await media(request('/media?v=2&download=1'), ctx)).status, 404);
  assert.equal((await PATCH(request('', { status: 'shared', attempts: 2 }), ctx)).status, 404);
  assert.deepEqual(calls, ['weekly_reel_reviews','weekly_reel_reviews','weekly_reel_drafts','weekly_reel_reviews',
    'weekly_reel_reviews'].map(name => '/rest/v1/' + name));
});

test('a queued recut shows progress without signing the previous revision', async t => {
  const calls = setup(t, {withdrawn:true, rendering:true});
  const result = await detail(request(),ctx);
  assert.equal(result.status,202);
  assert.deepEqual(await result.json(),{rendering:true});
  assert.equal(calls.length,2);
});

test('rerenders require valid same-origin input and refuse stale selections without posting', async t => {
  const calls = setup(t);
  const old = process.env.GH_DISPATCH_TOKEN;
  delete process.env.GH_DISPATCH_TOKEN;
  t.after(() => { if (old) process.env.GH_DISPATCH_TOKEN=old; });
  const post = (body: object, origin='https://studio.invalid') => new NextRequest(url, {
    headers:{cookie,origin,'content-type':'application/json'},method:'POST',body:JSON.stringify(body),
  });
  const options = await choices(request(),ctx);
  assert.doesNotMatch(JSON.stringify(await options.json()),/private-file|drive_file_id/);
  for (const [run,body] of [[recut,{action:'regenerate'}],[renderStory,{asset:id,revision:id}]] as const) {
    assert.equal((await run(post({...body,attempts:2},'https://elsewhere.invalid'),ctx)).status,403);
    assert.equal((await run(post({...body,attempts:2,publish:true}),ctx)).status,400);
    assert.equal((await run(post({...body,attempts:1}),ctx)).status,409);
    assert.equal((await run(post({...body,attempts:2}),ctx)).status,202);
  }
  assert.equal(calls.length,5);
});

test('only an exact, current finished alternate can be previewed and selected without dispatch', async t => {
  const calls = setup(t);
  const asset = '/options?asset=' + alt + '&preview=' + alt;
  assert.equal((await choices(request(asset + '&v=1'), ctx)).status, 404);
  assert.equal((await choices(request(asset + '&v=2'), ctx)).status, 307);
  const select = (preview?: string) => renderStory(new NextRequest(url, {
    headers: {cookie, 'content-type':'application/json', origin:'https://studio.invalid'}, method:'POST',
    body: JSON.stringify({asset:alt, attempts:2, revision:id, action:'select', preview}),
  }), ctx);
  assert.equal((await select()).status,400);
  assert.equal((await select(id)).status,409);
  assert.equal((await select(alt)).status,200);
  assert.equal(calls.filter(p => p.includes('/object/sign/')).length,1);
  assert.equal(calls.filter(p => p.includes('/rpc/')).length,2);
});

test('playback and download only sign the current private MP4', async t => {
  setup(t, { apps: ['*'] });
  assert.equal((await (await list(request())).json()).items[0].id, id);
  const draft = await detail(request(), ctx);
  assert.equal(draft.headers.get('cache-control'), 'private, no-store');
  assert.equal((await draft.json()).item.status, 'ready');
  for (const download of [false, true]) {
    const res = await media(request('/media?v=2' + (download ? '&download=1' : '')), ctx);
    assert.equal(res.status, 307);
    assert.equal(res.headers.get('cache-control'), 'private, no-store');
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
    const location = new URL(res.headers.get('location')!);
    assert.equal(location.host, 'db.invalid');
    assert.equal(location.searchParams.get('download'), download ? 'France94-S50-2026-12-07.mp4' : null);
  }
});

test('reviewing, reopening and marking as posted never dispatch, schedule or publish anything', async t => {
  const calls = setup(t);
  const update = (status: string, attempts = 2) => PATCH(request('', { status, attempts }), ctx);
  assert.equal((await update('publish')).status, 400);
  assert.equal((await PATCH(request('', { status: 'shared', attempts: 2, publish: true }), ctx)).status, 400);
  assert.equal((await update('shared', 1)).status, 409);
  for (const status of ['dismissed', 'ready', 'shared', 'shared']) {
    assert.equal((await (await update(status)).json()).item.status, status);
  }
  assert.equal((await update('dismissed')).status, 409);
  assert.equal(calls.filter(path => path.endsWith('_drafts')).length, 3);
  assert.ok(calls.every(path => path.startsWith('/rest/v1/weekly_reel_')));
});

test('a concurrent review cannot be overwritten', async t => {
  setup(t, { conflict: true });
  assert.equal((await PATCH(request('', { status: 'dismissed', attempts: 2 }), ctx)).status, 409);
});
