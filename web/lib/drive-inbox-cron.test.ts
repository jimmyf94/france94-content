import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';

import { POST } from '../app/api/cron/drive-inbox/route.js';

function setup(t: TestContext, options: {
  photo?: boolean; githubError?: boolean; driveError?: boolean; alerted?: boolean;
  dispatched?: boolean; started?: boolean; expired?: boolean;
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
  const calls: string[] = [];
  let claimed = false;
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init: RequestInit) => {
    const { pathname, searchParams } = new URL(input);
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
          alerted_at: options.alerted ? recent : null}]);
      }
      assert.equal(searchParams.get('request_id'), 'eq.7');
      calls.push(...Object.keys(body));
      return new Response(null, {status: 204});
    }
    if (pathname === '/rest/v1/pipeline_settings') {
      calls.push('settings');
      return Response.json([{ auto_ingest_enabled: true, auto_ingest_interval_minutes: 720,
        last_run_status: 'ok', updated_at: recent, last_run_finished_at: recent,
        last_run_started_at: options.started ? new Date().toISOString() : old }]);
    }
    if (pathname === '/token') return Response.json({ access_token: 'test' });
    if (pathname === '/drive/v3/files') {
      calls.push('drive');
      if (options.driveError) return new Response('private details', { status: 403 });
      return Response.json({ files: options.photo ? [{id:'photo', mimeType:'image/jpeg'}] : [] });
    }
    if (pathname === '/rest/v1/content_assets') return Response.json([]);
    assert.equal(pathname, '/repos/example/content/actions/workflows/auto-ingest.yml/dispatches');
    const { inputs, ref } = JSON.parse(String(init.body));
    assert.equal(ref, 'main');
    calls.push([inputs.stage, inputs.trigger].filter(Boolean).join('/'));
    return new Response(null, { status: options.githubError ? 403 : 204 });
  });
  const post = (value: string = ticket) => POST(new Request('https://studio.invalid/api/cron/drive-inbox', {
    method: 'POST', headers: { 'x-inbox-ticket': value },
  }));
  return { calls, post };
}

test('invalid, expired and replayed tickets cannot start a second check', async t => {
  const { calls, post } = setup(t);
  assert.equal((await post('')).status, 401);
  assert.equal((await post(randomUUID())).status, 401);
  assert.deepEqual((await Promise.all([post(), post()])).map(r => r.status).sort(), [200, 401]);
  assert.deepEqual(calls, ['settings', 'drive']);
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
  assert.deepEqual(calls, ['settings']);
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
