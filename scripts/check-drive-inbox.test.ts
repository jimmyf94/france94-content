import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import { checkDriveInbox } from './check-drive-inbox.ts';

const now = Date.parse('2026-12-16T12:00:00Z');
const recent = new Date(now - 60_000).toISOString();
const old = new Date(now - 13 * 3_600_000).toISOString();

function mockInbox(t: TestContext, options: {
  settings?: Record<string, unknown>;
  pages?: object[];
  registered?: string[];
  backlog?: boolean;
  driveFailure?: boolean;
} = {}) {
  const calls: string[] = [];
  const settings = {
    auto_ingest_enabled: true, auto_ingest_interval_minutes: 720, last_run_status: 'ok',
    last_run_finished_at: recent, last_run_summary: null, updated_at: recent, ...options.settings,
  };
  Object.assign(process.env, {
    GOOGLE_OAUTH_CLIENT_SECRETS_JSON: JSON.stringify({ installed: { client_id: 'test', client_secret: 'test' } }),
    GOOGLE_REFRESH_TOKEN: 'test', GOOGLE_DRIVE_FOLDER_ID: 'inbox',
    SUPABASE_URL: 'https://db.invalid', SUPABASE_SERVICE_ROLE_KEY: 'test',
  });
  let page = 0;
  t.mock.method(globalThis, 'fetch', async (input: URL | string, init: RequestInit) => {
    const { pathname, searchParams } = new URL(input);
    if (pathname === '/rest/v1/pipeline_settings') {
      if (init.method === 'PATCH') {
        calls.push('heartbeat');
        assert.equal(searchParams.get('updated_at'), 'eq.' + settings.updated_at);
        assert.deepEqual(JSON.parse(String(init.body)), { updated_at: new Date(now).toISOString() });
        return new Response(null, {status: 204});
      }
      calls.push('settings');
      return Response.json([settings]);
    }
    if (pathname === '/token') {
      calls.push('oauth');
      return Response.json({ access_token: 'test' });
    }
    if (pathname === '/drive/v3/files') {
      calls.push('drive');
      assert.match(searchParams.get('q')!, /'inbox' in parents and trashed = false/);
      assert.equal(searchParams.get('fields'), 'nextPageToken,incompleteSearch,files(id,mimeType,name)');
      assert.equal(searchParams.get('pageToken'), page ? 'next' : null);
      if (options.driveFailure) return new Response('private details', { status: 403 });
      return Response.json(options.pages?.[page++] ?? { files: [] });
    }
    assert.equal(pathname, '/rest/v1/content_assets');
    if (searchParams.has('or')) {
      calls.push('backlog');
      assert.equal(searchParams.get('limit'), '1');
      return Response.json(options.backlog ? [{ id: 'existing' }] : []);
    }
    calls.push('lookup:' + searchParams.get('drive_file_id'));
    return Response.json((options.registered ?? []).map(drive_file_id => ({drive_file_id})));
  });
  return calls;
}

test('disabled automation makes no Drive request', async t => {
  const calls = mockInbox(t, { settings: { auto_ingest_enabled: false } });
  assert.equal(await checkDriveInbox(now), 'disabled');
  assert.deepEqual(calls, ['settings']);
});

test('a pending manual run takes priority over an automatic check', async t => {
  const calls = mockInbox(t, { settings: { last_run_status: 'dispatching' } });
  assert.equal(await checkDriveInbox(now), 'idle');
  assert.deepEqual(calls, ['settings']);
});

test('quiet inbox skips asset lookup, heartbeat and worker', async t => {
  const calls = mockInbox(t);
  assert.equal(await checkDriveInbox(now), 'idle');
  assert.deepEqual(calls, ['settings', 'oauth', 'drive']);
});

for (const state of ['running', 'dispatching']) {
  test('a manual ' + state + ' worker prevents repeat dispatch but can clear a blocked predecessor', async t => {
    const calls = mockInbox(t, { settings: { last_run_status: state, last_run_started_at: old } });
    const queued = new Date(now - 20 * 60_000).toISOString();
    assert.equal(await checkDriveInbox(now, queued, async () => {
      calls.push('check automatic predecessor');
      return false;
    }), 'idle');
    assert.deepEqual(calls, state === 'running' ? ['settings'] : ['settings', 'check automatic predecessor']);
  });
}

test('one unseen video triggers within the retry interval and stops pagination', async t => {
  const calls = mockInbox(t, { pages: [{files: [{ id: 'new', mimeType: 'video/quicktime' }], nextPageToken: 'next'}] });
  assert.equal(await checkDriveInbox(now), 'new_media');
  assert.deepEqual(calls, ['settings', 'oauth', 'drive', 'lookup:in.(new)']);
});

test('look past registered duplicates and unrelated files to find HEIC on a later page', async t => {
  const calls = mockInbox(t, { registered: ['dup'], pages: [
    { files: [{id: 'dup', mimeType: 'image/jpeg'}, {id: 'doc', mimeType: 'text/plain'}], nextPageToken: 'next' },
    { files: [{id: 'new', name: 'image.HEIC', mimeType: 'application/octet-stream'}] },
  ] });
  assert.equal(await checkDriveInbox(now), 'new_media');
  assert.deepEqual(calls.slice(3), ['lookup:in.(dup)', 'drive', 'lookup:in.(new)']);
});

test('known files and an empty backlog never install the worker, even after 12 hours', async t => {
  const calls = mockInbox(t, { registered: ['dup'], pages: [{files: [{id:'dup', mimeType:'audio/wav'}]}],
    settings: { last_run_finished_at: old, updated_at: old } });
  assert.equal(await checkDriveInbox(now), 'idle');
  assert.deepEqual(calls.slice(-3), ['lookup:in.(dup)', 'backlog', 'heartbeat']);
});

test('unfinished work retries after the interval with an empty inbox', async t => {
  mockInbox(t, { backlog: true, settings: { last_run_finished_at: old } });
  assert.equal(await checkDriveInbox(now), 'retry');
});

test('capped batches resume without another probe', async t => {
  const calls = mockInbox(t, { settings: { last_run_summary: { asset_stop_reason: 'max_passes' } } });
  assert.equal(await checkDriveInbox(now), 'resume');
  assert.deepEqual(calls, ['settings']);
});

test('a Drive failure fails the check without leaking private details or faking activity', async t => {
  const calls = mockInbox(t, { driveFailure: true, settings: { updated_at: old } });
  await assert.rejects(checkDriveInbox(now), {message: 'Drive HTTP 403'});
  assert.deepEqual(calls, ['settings', 'oauth', 'drive']);
});
