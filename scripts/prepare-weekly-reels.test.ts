import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createClient } from '@supabase/supabase-js';
import { sendPushover } from './notify-ingest.js';
import { prepareWeeklyReel } from './prepare-weekly-reels.js';

const id = '76ee6629-c0ab-42b9-b57c-d5d032d46d1d';
const week = {
  week_start: '2026-12-07', week_end: '2026-12-13', week_number: 50, source_hash: 'hash',
  parent_id: 'private-parent', folder_id: 'private-folder', stack_id: 'private-stack',
  filename: 'S50_2026-12-07_2026-12-13_bilan_stack_white.webm',
};
const media = ['video', 'image', 'video'].map((media_type, i) => ({
  id: 'asset' + i, drive_file_id: 'private-' + i, media_type, checksum: 'hash-' + i, week_start: week.week_start, selectable: true,
}));
const cut = {
  mp4: Buffer.from('mock mp4'), seconds: 17.2, assetIds: media.map(m => m.id), videoCount: 2, photoCount: 1,
};

function setup(t: TestContext, mode: 'empty' | 'conflict' | 'new' | 'retry' | 'withdrawn' | 'changed' | 'rejected') {
  const calls: string[] = [];
  const retry = mode === 'retry' || mode === 'rejected';
  const attempts = retry ? 3 : 1;
  const job = retry ? { ...week, id, attempts, status: 'ready', notice_only: true }
    : { ...week, id: null, attempts: null, status: null, notice_only: false };
  const ready = { ...week, id, attempts, status: 'ready', video_count: 2, photo_count: 1, duration_seconds: cut.seconds };
  let notice: URLSearchParams | undefined;
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    const { host, pathname, searchParams } = new URL(input);
    if (host === 'api.pushover.net' && pathname === '/1/messages.json') {
      calls.push('notify');
      notice = init.body as URLSearchParams;
      return Response.json({ status: mode === 'rejected' ? 0 : 1 });
    }
    assert.equal(host, 'db.invalid');
    const one = (row: object) => Response.json(new Headers(init.headers).get('accept')?.includes('object') ? row : [row]);
    switch (pathname) {
      case '/rest/v1/weekly_reel_queue':
        return Response.json(mode === 'empty' ? [] : [job]);
      case '/rest/v1/weekly_reel_sources':
        assert.equal(searchParams.get('week_start'), 'eq.' + week.week_start);
        assert.equal(searchParams.get('selectable'), 'eq.true');
        if (mode === 'changed' && searchParams.has('id')) {
          return Response.json([{ ...media[0], checksum: 'other' }, ...media.slice(1)]);
        }
        return Response.json(media);
      case '/rest/v1/content_clips':
        return Response.json([]);
      case '/rest/v1/weekly_reel_weeks':
        assert.equal(searchParams.get('stack_id'), 'eq.' + week.stack_id);
        assert.equal(searchParams.get('source_hash'), 'eq.' + week.source_hash);
        return one(week);
      case '/rest/v1/weekly_reel_drafts': {
        if (init.method === 'GET') {
          assert.equal(searchParams.get('notified_at'), 'is.null');
          assert.equal(searchParams.get('reviewed_at'), 'is.null');
          return one({ id });
        }
        const body = JSON.parse(String(init.body));
        if (init.method === 'POST') {
          calls.push('insert');
          assert.equal(body.week_start, week.week_start);
          assert.equal(body.attempts, 1);
          if (mode === 'conflict') return Response.json({ code: '23505' }, { status: 409 });
        } else {
          assert.equal(searchParams.get('id'), 'eq.' + id);
          assert.equal(searchParams.get('attempts'), 'eq.' + attempts);
          assert.equal(body.attempts ?? attempts, attempts);
          if (body.notified_at) calls.push('receipt');
          else if (body.status === 'ready') {
            assert.deepEqual(body.asset_ids, cut.assetIds);
            calls.push('saved');
          } else calls.push('lease');
        }
        return one({ id, attempts });
      }
      case '/storage/v1/object/weekly-reels/' + id + '-1.mp4':
        assert.equal(new Headers(init.headers).get('content-type'), 'video/mp4');
        calls.push('upload');
        return Response.json({ Key: id });
      case '/rest/v1/weekly_reel_reviews':
        calls.push('verify');
        assert.equal(searchParams.get('id'), 'eq.' + id);
        return mode === 'withdrawn' ? Response.json([]) : one(ready);
      default:
        calls.push('unexpected ' + pathname);
        return new Response(null, { status: 403 });
    }
  });
  const db = createClient('https://db.invalid', 'test', { auth: { persistSession: false } });
  const run = () => prepareWeeklyReel(db, async (_, assets) => {
    calls.push('render');
    assert.deepEqual(assets.map(a => a.id), cut.assetIds);
    return cut;
  }, n => sendPushover(n, { PUSHOVER_APP_TOKEN: 'test', PUSHOVER_USER_KEY: 'test' }));
  return { calls, run, notice: () => notice! };
}

for (const mode of ['empty', 'conflict'] as const) {
  test('weekly worker stays idle for ' + mode, async t => {
    const { run, calls } = setup(t, mode);
    assert.deepEqual(await run(), { rendered: 0, notified: 0, failed: 0 });
    assert.deepEqual(calls, mode === 'empty' ? [] : ['insert']);
  });
}

test('one versioned private upload and one Studio review link, followed by a delivery receipt', async t => {
  const { run, calls, notice } = setup(t, 'new');
  assert.deepEqual(await run(), { rendered: 1, notified: 1, failed: 0 });
  assert.deepEqual(calls, ['insert', 'render', 'upload', 'saved', 'verify', 'notify', 'receipt']);
  assert.equal(notice().get('url'), 'https://content.france94.fr/content/weekly-reels/' + id);
  assert.match(notice().get('message')!, /S50 · 17s · 2 videos · 1 photo/);
  assert.doesNotMatch(notice().toString(), /private-|github|googledrive/);
});

for (const mode of ['retry', 'rejected'] as const) {
  test('notification-only ' + mode + ' reuses the same media version', async t => {
    const { run, calls } = setup(t, mode);
    const result = await run();
    assert.equal(result.failed, mode === 'retry' ? 0 : 1);
    assert.equal(result.rendered, 0);
    assert.equal(result.notified, mode === 'retry' ? 1 : 0);
    assert.deepEqual(calls, ['lease', 'verify', 'notify', ...(mode === 'retry' ? ['receipt'] : [])]);
  });
}

test('changed source bytes during composition cancel the upload', async t => {
  const { run, calls } = setup(t, 'changed');
  assert.deepEqual(await run(), { rendered: 0, notified: 0, failed: 0 });
  assert.deepEqual(calls, ['insert', 'render']);
});

test('withdrawing the underlying Stack or footage suppresses the review alert', async t => {
  const { run, calls } = setup(t, 'withdrawn');
  assert.deepEqual(await run(), { rendered: 1, notified: 0, failed: 0 });
  assert.deepEqual(calls, ['insert', 'render', 'upload', 'saved', 'verify']);
});
