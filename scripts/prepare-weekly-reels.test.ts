import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createClient } from '@supabase/supabase-js';
import { sendPushover } from './notify-ingest.js';
import { prepareWeeklyReel, savedStory, type WeeklyStory } from './prepare-weekly-reels.js';

const id = '76ee6629-c0ab-42b9-b57c-d5d032d46d1d';
const week = {
  week_start: '2026-12-07', week_end: '2026-12-13', week_number: 50, source_hash: 'hash',
  parent_id: 'private-parent', folder_id: 'private-folder', stack_id: 'private-stack',
  filename: 'S50_2026-12-07_2026-12-13_bilan_stack_white.webm',
};
type Mode = 'empty' | 'conflict' | 'new' | 'retry' | 'withdrawn' | 'changed' | 'stale' | 'rejected' | 'reordered' | 'omitted';

function storyAt(i: number): WeeklyStory & { week_start: string } {
  // Two workouts can share a timestamp. The activity ID breaks ties, not the asset ID.
  return {
    week_start: week.week_start, start_date_local: '2026-12-0' + (7 + Math.floor(i / 4)) + 'T09:00:00',
    activity_id: i + 10, asset_id: 'asset-' + (100 - i), story_key: 'key-' + i, reuse_file: i === 0,
    story_id: i === 0 ? 'c84193bf-4289-42d2-846d-d7f5a46f38cb' : null,
    media_type: i % 2 ? 'image' : 'video', discipline: i % 2 ? 'Swimming' : 'Cycling',
    drive_file_id: 'private-' + i, checksum: 'hash-' + i, root_id: 'private-root',
    folder_id: 'private-day', overlay_id: 'overlay-' + i, filename: 'overlay-' + i + '.png',
  };
}

test('only downloads reusable Stories from private storage with their original file type', async t => {
  const paths: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    paths.push(input);
    return new Response(new Uint8Array([0, 7, 255]));
  });
  const db = createClient('https://db.invalid', 'test', { auth: { persistSession: false } });
  const story = storyAt(0);
  await assert.rejects(savedStory(db, { ...story, reuse_file: false }), /Missing current Story/);
  await assert.rejects(savedStory(db, { ...story, story_id: null }), /Missing current Story/);
  for (const media_type of ['video', 'image'] as const) {
    assert.deepEqual(await savedStory(db, { ...story, media_type }), Buffer.from([0, 7, 255]));
  }
  const path = 'https://db.invalid/storage/v1/object/strava-stories/' + story.story_id;
  assert.deepEqual(paths, [path + '.mp4', path + '.jpg']);
});

function setup(t: TestContext, mode: Mode, count = 2) {
  const stories = Array.from({ length: count }, (_, i) => storyAt(i));
  const keys = stories.map(s => s.story_key);
  const cut = {
    mp4: Buffer.from('mock mp4'), seconds: 17.2, assetIds: stories.map(s => s.asset_id),
    videoCount: Math.ceil(count / 2), photoCount: Math.floor(count / 2),
  };
  let reads = 0;
  const calls: string[] = [];
  const retry = mode === 'retry' || mode === 'rejected';
  const attempts = retry ? 3 : 1;
  const item = retry ? { ...week, id, attempts, status: 'ready', notice_only: true }
    : { ...week, id: null, attempts: null, status: null, notice_only: false };
  const job = { ...item, story_keys: keys };
  const ready = { ...week, id, attempts, status: 'ready', video_count: cut.videoCount, photo_count: cut.photoCount,
    duration_seconds: cut.seconds };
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
      case '/rest/v1/weekly_reel_stories':
        assert.equal(searchParams.get('week_start'), 'eq.' + week.week_start);
        assert.equal(searchParams.get('order'), 'start_date_local.asc,activity_id.asc');
        assert.equal(searchParams.has('limit'), false);
        reads++;
        if (mode === 'stale' || (mode === 'changed' && reads === 2)) {
          return Response.json([{ ...stories[0], story_key: 'replacement' }, ...stories.slice(1)]);
        }
        return Response.json(stories);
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
            assert.deepEqual(body.story_keys, keys);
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
  const run = () => prepareWeeklyReel(db, async (queued, selected) => {
    calls.push('render');
    assert.deepEqual(queued.story_keys, keys);
    assert.deepEqual(selected, stories);
    if (mode === 'reordered') return { ...cut, assetIds: [...cut.assetIds].reverse() };
    if (mode === 'omitted') return { ...cut, assetIds: cut.assetIds.slice(1) };
    return cut;
  }, n => sendPushover(n, { PUSHOVER_APP_TOKEN: 'test', PUSHOVER_USER_KEY: 'test' }));
  return { calls, run, reads: () => reads, notice: () => notice! };
}

for (const mode of ['empty', 'conflict'] as const) {
  test('weekly worker stays idle for ' + mode, async t => {
    const { run, calls } = setup(t, mode);
    assert.deepEqual(await run(), { rendered: 0, notified: 0, failed: 0 });
    assert.deepEqual(calls, mode === 'empty' ? [] : ['insert']);
  });
}

for (const count of [1, 2, 10]) {
  test('uses every Story in workout order and sends one review link for a week of ' + count, async t => {
    const { run, calls, notice, reads } = setup(t, 'new', count);
    assert.deepEqual(await run(), { rendered: 1, notified: 1, failed: 0 });
    assert.equal(reads(), 2);
    assert.deepEqual(calls, ['insert', 'render', 'upload', 'saved', 'verify', 'notify', 'receipt']);
    assert.equal(notice().get('url'), 'https://content.france94.fr/content/weekly-reels/' + id);
    assert.match(notice().get('message')!, /S50/);
    assert.ok(notice().get('message')!.includes(count + (count === 1 ? ' Story' : ' Stories')));
    assert.doesNotMatch(notice().toString(), /private-|github|googledrive/);
  });
}

for (const mode of ['retry', 'rejected'] as const) {
  test('notification-only ' + mode + ' reuses the same media version', async t => {
    const { run, calls, reads } = setup(t, mode);
    const result = await run();
    assert.equal(reads(), 0);
    assert.equal(result.failed, mode === 'retry' ? 0 : 1);
    assert.equal(result.rendered, 0);
    assert.equal(result.notified, mode === 'retry' ? 1 : 0);
    assert.deepEqual(calls, ['lease', 'verify', 'notify', ...(mode === 'retry' ? ['receipt'] : [])]);
  });
}

for (const mode of ['stale', 'changed', 'reordered', 'omitted'] as const) {
  test('refuses to upload or send a partial or outdated Reel: ' + mode, async t => {
    const { run, calls, reads } = setup(t, mode);
    const result = await run();
    assert.equal(result.rendered, 0);
    assert.equal(result.notified, 0);
    assert.equal(result.failed, mode === 'omitted' || mode === 'reordered' ? 1 : 0);
    assert.deepEqual(calls, mode === 'stale' ? ['insert'] : ['insert', 'render']);
    if (mode === 'changed') assert.equal(reads(), 2);
  });
}

test('withdrawing the underlying Stack or footage suppresses the review alert', async t => {
  const { run, calls } = setup(t, 'withdrawn');
  assert.deepEqual(await run(), { rendered: 1, notified: 0, failed: 0 });
  assert.deepEqual(calls, ['insert', 'render', 'upload', 'saved', 'verify']);
});
