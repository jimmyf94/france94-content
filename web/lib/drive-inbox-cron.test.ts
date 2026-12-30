import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';

import { POST } from '../app/api/cron/drive-inbox/route.js';

function setup(t: TestContext, options: {
  photo?: boolean; githubError?: boolean; driveError?: boolean; alerted?: boolean;
  dispatched?: boolean; started?: boolean; expired?: boolean;
  waiting?: 'queued' | 'completed' | 'retry' | 'error';
  previews?: boolean; stories?: boolean; storyDispatched?: boolean; weekly?: boolean; weeklyDispatched?: boolean;
} = {}) {
  Object.assign(process.env, {
    GOOGLE_OAUTH_CLIENT_SECRETS_JSON: JSON.stringify({ installed: { client_id: 'test', client_secret: 'test' } }),
    GOOGLE_REFRESH_TOKEN: 'test', GOOGLE_DRIVE_FOLDER_ID: 'inbox',
    SUPABASE_URL: 'https://db.invalid', SUPABASE_SERVICE_ROLE_KEY: 'test',
    GH_REPOSITORY: 'example/content', GH_DISPATCH_TOKEN: 'test', GH_DISPATCH_REF: 'main',
  });
  const ticket = randomUUID();
  const recent = new Date(Date.now() - 60_000).toISOString();
  const old = new Date(Date.now() - 600_000).toISOString();
  const delayed = new Date(Date.now() - 20 * 60_000).toISOString();
  const earlier = new Date(Date.now() - 50 * 60_000).toISOString();
  const calls: string[] = [];
  let claimed = false;
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init: RequestInit) => {
    const { pathname, searchParams } = new URL(input);
    if (pathname.startsWith('/v25.0/12345')) {
      assert.equal(init.method, 'GET');
      calls.push(pathname);
      return Response.json(pathname.endsWith('limit') ? { data: [{ quota_usage: 0 }] } : { id: '12345', username: 'test.runner' });
    }
    if (pathname === '/rest/v1/drive_inbox_poll') {
      assert.equal(init.method, 'PATCH');
      const body = JSON.parse(String(init.body));
      if (body.ticket_hash === null) {
        const issued = options.expired ? old : recent;
        assert.match(searchParams.get('issued_at')!, /^gte\./);
        if (claimed || issued < searchParams.get('issued_at')!.slice(4) ||
            searchParams.get('ticket_hash') !== 'eq.' + createHash('sha256').update(ticket).digest('hex')) {
          return Response.json([]);
        }
        claimed = true;
        return Response.json([{request_id: 7, dispatched_at: options.dispatched ? recent : null,
          ...(options.waiting ? { dispatched_at: delayed, ingest_run_id: 45,
            ingest_wait_since: options.waiting === 'retry' ? earlier : delayed } : {}),
          alerted_at: options.alerted ? recent : null,
          ...(options.weekly !== undefined ? { weekly_reels_dispatched_at: options.weeklyDispatched ? recent : null } : {}),
          stories_dispatched_at: options.storyDispatched ? recent : null}]);
      }
      assert.equal(searchParams.get('request_id'), 'eq.7');
      if (options.waiting && body.dispatched_at) assert.equal(body.ingest_run_id, 46);
      calls.push(...Object.keys(body));
      return new Response(null, {status: 204});
    }
    if (pathname === '/rest/v1/pipeline_settings') {
      calls.push('settings');
      return Response.json([{ auto_ingest_enabled: true, auto_ingest_interval_minutes: 720,
        last_run_status: 'ok', updated_at: recent, last_run_finished_at: recent,
        last_run_started_at: options.started ? new Date().toISOString() : options.waiting ? earlier : old }]);
    }
    if (pathname === '/token') return Response.json({ access_token: 'test' });
    if (pathname === '/drive/v3/files') {
      calls.push('drive');
      if (options.driveError) return new Response('private details', { status: 403 });
      return Response.json({ files: options.photo ? [{id:'photo', mimeType:'image/jpeg'}] : [] });
    }
    if (pathname === '/rest/v1/content_assets') return Response.json([]);
    if (pathname === '/rest/v1/weekly_reel_reviews') {
      calls.push('weekly-music');
      assert.equal(searchParams.get('status'), 'eq.ready');
      assert.equal(searchParams.get('limit'), '1');
      return Response.json([]);
    }
    if (pathname === '/rest/v1/weekly_reel_queue') {
      calls.push('weekly');
      return Response.json(options.weekly ? [{ week_start: '2026-12-07' }] : []);
    }
    if (pathname === '/repos/example/content/actions/workflows/weekly-reels.yml/dispatches') {
      assert.deepEqual(JSON.parse(String(init.body)), { ref: 'main' });
      calls.push('compose');
      return new Response(null, {status: options.githubError ? 403 : 204});
    }
    if (pathname === '/rest/v1/strava_story_options') {
      assert.equal(searchParams.get('due'), 'eq.true');
      assert.equal(searchParams.get('limit'), '1');
      return Response.json(options.previews ? [{ id: 'preview' }] : []);
    }
    if (pathname === '/rest/v1/strava_story_matches') {
      assert.equal(searchParams.get('due'), 'eq.true');
      assert.equal(searchParams.get('limit'), '1');
      calls.push('stories');
      return Response.json(options.stories ? [{ activity_id: 1 }] : []);
    }
    if (pathname === '/repos/example/content/actions/workflows/strava-stories.yml/dispatches') {
      assert.deepEqual(JSON.parse(String(init.body)), { ref: 'main' });
      calls.push('prepare');
      return new Response(null, {status: options.githubError ? 403 : 204});
    }
    if (pathname.startsWith('/repos/example/content/actions/runs/45')) {
      calls.push(pathname.split('/').pop()!);
      if (options.waiting === 'error') return new Response(null, { status: 503 });
      if (pathname.endsWith('/jobs')) return Response.json({ total_count: 1, jobs: [
        { name: 'tick', run_id: 45, run_attempt: 1, status: 'queued', runner_id: null, runner_name: null, steps: [] },
      ] });
      if (pathname.endsWith('/cancel')) return new Response(null, { status: 202 });
      return Response.json({ id: 45, repository: { full_name: 'example/content' }, run_attempt: 1,
        path: '.github/workflows/auto-ingest.yml', head_branch: 'main', event: 'workflow_dispatch',
        status: options.waiting, created_at: delayed });
    }
    assert.equal(pathname, '/repos/example/content/actions/workflows/auto-ingest.yml/dispatches');
    const { inputs, ref } = JSON.parse(String(init.body));
    assert.equal(ref, 'main');
    calls.push([inputs.stage, inputs.trigger].filter(Boolean).join('/'));
    if (options.waiting) return Response.json({ workflow_run_id: 46 });
    return new Response(null, { status: options.githubError ? 403 : 204 });
  });
  const post = (value: string = ticket, check = '') => POST(new Request('https://studio.invalid/api/cron/drive-inbox', {
    method: 'POST', headers: { 'x-inbox-ticket': value, 'x-inbox-check': check },
  }));
  return { calls, post };
}

test('invalid, expired and replayed tickets cannot start a second check', async t => {
  const { calls, post } = setup(t);
  assert.equal((await post('')).status, 401);
  assert.equal((await post(randomUUID())).status, 401);
  assert.deepEqual((await Promise.all([post(), post()])).map(r => r.status).sort(), [200, 401]);
  assert.deepEqual(calls, ['settings', 'drive', 'stories']);
});

test('reject expired ticket before accessing Drive', async t => {
  const { calls, post } = setup(t, { expired: true });
  assert.equal((await post()).status, 401);
  assert.deepEqual(calls, []);
});

test('one JPEG dispatches only the asset worker even within the retry interval', async t => {
  const { calls, post } = setup(t, { photo: true, dispatched: true, started: true });
  assert.equal((await post()).status, 202);
  assert.deepEqual(calls, ['settings', 'drive', 'assets_only/new_media', 'dispatched_at']);
});

test('queued worker suppresses a duplicate dispatch', async t => {
  const { calls, post } = setup(t, { photo: true, dispatched: true });
  assert.equal((await post()).status, 200);
  assert.deepEqual(calls, ['settings', 'stories']);
});

test('a stalled import is cancelled without dispatching over an unconfirmed cancellation', async t => {
  const { calls, post } = setup(t, { photo: true, waiting: 'queued' });
  assert.equal((await post()).status, 200);
  assert.deepEqual(calls, ['settings', '45', 'jobs', '45', 'cancel', 'stories']);
});

for (const photo of [true, false]) {
  test('confirmed cancellation rechecks Drive before retrying, photo present = ' + photo, async t => {
    const { calls, post } = setup(t, { photo, waiting: 'completed' });
    assert.equal((await post()).status, photo ? 202 : 200);
    assert.deepEqual(calls, ['settings', '45', 'drive', ...(photo
      ? ['assets_only/new_media', 'dispatched_at', 'ingest_run_id'] : ['stories'])]);
  });
}

test('a second stall backs off without creating another queued import', async t => {
  const { calls, post } = setup(t, { photo: true, waiting: 'retry' });
  assert.equal((await post()).status, 200);
  assert.deepEqual(calls, ['settings', 'stories']);
});

test('an unavailable GitHub status never creates an extra dispatch or Drive outage notice', async t => {
  const { calls, post } = setup(t, { photo: true, waiting: 'error' });
  assert.equal((await post()).status, 200);
  assert.deepEqual(calls, ['settings', '45', 'stories']);
});

test('a later overlay starts Story preparation without a new inbox upload', async t => {
  const { calls, post } = setup(t, { stories: true });
  assert.equal((await post()).status, 202);
  assert.deepEqual(calls, ['settings', 'drive', 'stories', 'prepare', 'stories_dispatched_at']);
});

test('pending alternatives dispatch even when the main Story is already ready', async t => {
  const { calls, post } = setup(t, { previews: true });
  assert.equal((await post()).status, 202);
  assert.deepEqual(calls, ['settings', 'drive', 'stories', 'prepare', 'stories_dispatched_at']);
});

test('recently queued Stories do not dispatch a second worker', async t => {
  const { calls, post } = setup(t, { stories: true, storyDispatched: true });
  assert.equal((await post()).status, 200);
  assert.deepEqual(calls, ['settings', 'drive']);
});

test('a rejected Story dispatch remains eligible for retry', async t => {
  const { calls, post } = setup(t, { stories: true, githubError: true });
  assert.equal((await post()).status, 502);
  assert.deepEqual(calls, ['settings', 'drive', 'stories', 'prepare']);
});

test('a failed dispatch leaves the next poll free to retry', async t => {
  const { calls, post } = setup(t, { photo: true, githubError: true });
  assert.equal((await post()).status, 502);
  assert.deepEqual(calls, ['settings', 'drive', 'assets_only/new_media']);
});

for (const alerted of [false, true]) {
  test('Drive failures send a throttled alert, already alerted = ' + alerted, async t => {
    const { calls, post } = setup(t, { driveError: true, alerted });
    const res = await post();
    assert.equal(res.status, 502);
    assert.deepEqual(await res.json(), { error: 'Drive HTTP 403' });
    assert.deepEqual(calls, ['settings', 'drive', ...(alerted ? [] : ['check_failed', 'alerted_at'])]);
  });
}

test('only an explicit ticketed account check reads Instagram and it cannot publish or dispatch', async t => {
  const { calls, post } = setup(t, { stories: true });
  Object.assign(process.env, {
    INSTAGRAM_GRAPH_ACCESS_TOKEN: 'test', INSTAGRAM_BUSINESS_ACCOUNT_ID: '12345', INSTAGRAM_GRAPH_API_VERSION: 'v25.0',
  });
  assert.equal((await post(randomUUID(), 'story-account')).status, 401);
  assert.deepEqual(calls, []);
  assert.deepEqual(await (await post(undefined, 'story-account')).json(), { username: 'test.runner' });
  assert.equal((await post(undefined, 'story-account')).status, 401);
  assert.deepEqual(calls, ['/v25.0/12345', '/v25.0/12345/content_publishing_limit']);
});

test('only a due weekly export starts the private Reel worker, after imports and Story checks', async t => {
  const { calls, post } = setup(t, { weekly: true });
  assert.equal((await post()).status, 202);
  assert.deepEqual(calls, ['settings','drive','stories','weekly','compose','weekly_reels_dispatched_at']);
});
for (const options of [{weekly:false}, {weekly:true, weeklyDispatched:true}, {weekly:true, photo:true}]) {
  test('weekly Reel dispatch waits for matching assets and a free queue ' + JSON.stringify(options), async t => {
    const { calls, post } = setup(t, options);
    await post();
    assert.ok(!calls.includes('compose'));
  });
}

test('music check is one-use and never dispatches, even if the latest edit is missing', async t => {
  const { calls, post } = setup(t, { stories: true, weekly: true });
  assert.equal((await post(randomUUID(), 'weekly-music')).status, 401);
  assert.deepEqual(calls, []);
  assert.equal((await post(undefined, 'weekly-music')).status, 502);
  assert.equal((await post(undefined, 'weekly-music')).status, 401);
  assert.deepEqual(calls, ['weekly-music']);
});
