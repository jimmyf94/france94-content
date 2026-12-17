import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { NextRequest } from 'next/server';

import { GET as list } from '../app/api/content-review/stories/route';
import { GET as detail, PATCH } from '../app/api/content-review/stories/[id]/route';
import { GET as media } from '../app/api/content-review/stories/[id]/media/route';

const id = '1cbd2e48-ff4c-44eb-9995-55d15462492d';
const ctx = { params: Promise.resolve({ id }) };
const url = 'https://studio.invalid/api/content-review/stories/' + id;

// Route-level tests run behind the same middleware boundary as other Studio APIs.
function request(body?: Record<string, unknown>, download = false) {
  return new NextRequest(url + (download ? '/media?download=1' : ''), {
    headers: { cookie: 'sb-test-auth-token=fixture', 'content-type': 'application/json' },
    method: body ? 'PATCH' : 'GET', body: body && JSON.stringify(body),
  });
}

function setup(t: TestContext, available = true) {
  Object.assign(process.env, { SUPABASE_URL: 'https://db.invalid', SUPABASE_SERVICE_ROLE_KEY: 'test' });
  const calls: string[] = [];
  let status = 'ready';
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    const { host, pathname, searchParams } = new URL(input);
    assert.equal(host, 'db.invalid');
    calls.push(pathname);
    if (pathname === '/rest/v1/strava_story_matches') {
      assert.doesNotMatch(searchParams.get('select')!, /drive|overlay_id|root_id|folder_id|\*/);
      assert.ok(searchParams.has('status'));
      return Response.json(available ? [{ id, media_type: 'video', activity_date: '2026-12-16', status }] : []);
    }
    const body = JSON.parse(String(init.body));
    if (pathname === '/rest/v1/strava_story_drafts') {
      assert.equal(init.method, 'PATCH');
      assert.equal(searchParams.get('id'), 'eq.' + id);
      assert.equal(searchParams.get('status'), 'eq.' + status);
      assert.deepEqual(Object.keys(body).sort(), ['reviewed_at', 'status']);
      status = body.status;
      return Response.json([{ id }]);
    }
    assert.equal(pathname, '/storage/v1/object/sign/strava-stories/' + id + '.mp4');
    assert.equal(body.expiresIn, 600);
    return Response.json({ signedURL: '/object/sign/strava-stories/test.mp4?token=short' });
  });
  return calls;
}

test('signed-out requests cannot list, read, download or change Stories', async t => {
  const calls = setup(t);
  const req = new NextRequest(url);
  for (const response of await Promise.all([list(req), detail(req, ctx), media(req, ctx), PATCH(req, ctx)])) {
    assert.equal(response.status, 401);
  }
  assert.deepEqual(calls, []);
});

test('only media from a visible, rendered draft can be signed', async t => {
  const calls = setup(t, false);
  assert.equal((await media(request(), ctx)).status, 404);
  assert.equal((await detail(request(), ctx)).status, 404);
  assert.deepEqual(calls, Array(2).fill('/rest/v1/strava_story_matches'));
});

test('download uses a short-lived URL for the private Story, never a source file', async t => {
  setup(t);
  const res = await media(request(undefined, true), ctx);
  assert.equal(res.status, 307);
  assert.equal(res.headers.get('cache-control'), 'private, no-store');
  const signed = new URL(res.headers.get('location')!);
  assert.equal(signed.hostname, 'db.invalid');
  assert.match(signed.searchParams.get('download')!, /^France94-2026-12-16-.*\.mp4$/);
});

test('reviewing, downloading, dismissing, reopening and marking as posted never schedule or publish', async t => {
  const calls = setup(t);
  assert.equal((await (await list(request())).json()).items[0].status, 'ready');
  assert.equal((await (await detail(request(), ctx)).json()).item.status, 'ready');
  assert.equal((await media(request(), ctx)).status, 307);
  assert.equal((await PATCH(request({ status: 'publish' }), ctx)).status, 400);
  assert.equal((await PATCH(request({ status: 'shared', publish: true }), ctx)).status, 400);
  for (const status of ['dismissed', 'ready', 'shared', 'shared']) {
    assert.equal((await (await PATCH(request({ status }), ctx)).json()).item.status, status);
  }
  assert.equal(calls.filter(path => path.endsWith('_drafts')).length, 3);
  assert.ok(calls.every(path => /strava[_-]stor/.test(path)));
});
