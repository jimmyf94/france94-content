import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createClient } from '@supabase/supabase-js';
import { sendPushover } from './notify-ingest.js';
import { prepareWeeklyReel } from './prepare-weekly-reels.js';

const id = '76ee6629-c0ab-42b9-b57c-d5d032d46d1d';
const week = {
  week_start: '2026-12-07', week_end: '2026-12-13', week_number: 50, source_hash: 'hash',
  parent_id: 'private-parent', folder_id: 'private-folder', recap_id: 'private-recap',
  filename: 'S50_2026-12-07_2026-12-13_bilan_animation_white.webm',
};
type Mode = 'empty' | 'conflict' | 'new' | 'retry' | 'withdrawn' | 'changed' | 'stale' | 'rejected'
  | 'animation-changed' | 'image-source' | 'empty-cut' | 'duplicate' | 'foreign' | 'wrong-count' | 'photo';

function setup(t: TestContext, mode: Mode, count = 4) {
  const videos = Array.from({ length: count }, (_, i) => ({
    id: 'asset-' + i, video_key: 'key-' + i, drive_file_id: 'private-' + i, checksum: 'hash-' + i,
    week_start: week.week_start, shot_day: week.week_start, media_type: 'video', activity: 'bike',
    duration_seconds: 18, video_width: 1080, video_height: 1920, selectable: true,
  }));
  const clips = [{ content_asset_id: videos[0].id, start_sec: 1, end_sec: 4, visual_summary: 'Training ride' }];
  const keys = videos.map(v => v.video_key);
  // The edit can use just a subset of the eligible videos, in creative order.
  const assetIds = count === 1 ? [videos[0].id] : [videos[count - 1].id, videos[0].id];
  const cut = {
    mp4: Buffer.from('mock mp4'), seconds: 17.2, assetIds, videoCount: assetIds.length, photoCount: 0,
  };
  let reads = 0;
  const calls: string[] = [];
  const retry = mode === 'retry' || mode === 'rejected';
  const attempts = retry ? 3 : 1;
  const item = retry ? { ...week, id, attempts, status: 'ready', notice_only: true }
    : { ...week, id: null, attempts: null, status: null, notice_only: false };
  const job = { ...item, video_keys: keys };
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
      case '/rest/v1/weekly_reel_videos':
        assert.equal(searchParams.get('week_start'), 'eq.' + week.week_start);
        assert.equal(searchParams.get('order'), 'id.asc');
        assert.equal(searchParams.has('limit'), false);
        reads++;
        if (mode === 'image-source') return Response.json([{ ...videos[0], media_type: 'image' }, ...videos.slice(1)]);
        if (mode === 'stale' || (mode === 'changed' && reads === 2)) {
          // A change even to a source outside the final cut invalidates the planner snapshot.
          return Response.json(videos.map((v, i) => i === 1 ? { ...v, video_key: 'replacement' } : v));
        }
        return Response.json(videos);
      case '/rest/v1/content_clips':
        calls.push('clips');
        assert.equal(searchParams.get('select'), 'content_asset_id,start_sec,end_sec,visual_summary');
        assert.equal(searchParams.get('status'), 'eq.ready');
        assert.equal(searchParams.get('content_asset_id'), 'in.(' + videos.map(v => v.id).join(',') + ')');
        assert.equal(searchParams.get('order'), 'start_sec.asc');
        return Response.json(clips);
      case '/rest/v1/weekly_reel_animations':
        assert.equal(searchParams.get('week_start'), 'eq.' + week.week_start);
        assert.equal(searchParams.get('recap_id'), 'eq.' + week.recap_id);
        assert.equal(searchParams.get('source_hash'), 'eq.' + week.source_hash);
        return mode === 'animation-changed' ? Response.json([]) : one(week);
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
          assert.equal(body.recap_id, week.recap_id);
          assert.equal(body.attempts, 1);
          if (mode === 'conflict') return Response.json({ code: '23505' }, { status: 409 });
        } else {
          assert.equal(searchParams.get('id'), 'eq.' + id);
          assert.equal(searchParams.get('attempts'), 'eq.' + attempts);
          assert.equal(body.attempts ?? attempts, attempts);
          if (body.notified_at) calls.push('receipt');
          else if (body.status === 'ready') {
            assert.deepEqual(body.asset_ids, cut.assetIds);
            assert.deepEqual(body.video_keys, keys);
            assert.equal(body.video_count, assetIds.length);
            assert.equal(body.photo_count, 0);
            assert.ok(!body.story_keys && !body.reconstruct_stories);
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
  const run = () => prepareWeeklyReel(db, async (queued, available, moments) => {
    calls.push('render');
    assert.deepEqual(queued.video_keys, keys);
    assert.equal(queued.filename, week.filename);
    assert.deepEqual(available, videos);
    assert.deepEqual(moments, clips);
    switch (mode) {
      case 'empty-cut': return { ...cut, assetIds: [], videoCount: 0 };
      case 'duplicate': return { ...cut, assetIds: [assetIds[0], assetIds[0]] };
      case 'foreign': return { ...cut, assetIds: [assetIds[0], 'other-week'] };
      case 'wrong-count': return { ...cut, videoCount: assetIds.length + 1 };
      case 'photo': return { ...cut, photoCount: 1 };
      default: return cut;
    }
  }, n => sendPushover(n, { PUSHOVER_APP_TOKEN: 'test', PUSHOVER_USER_KEY: 'test' }));
  return { calls, run, reads: () => reads, notice: () => notice!, used: assetIds.length };
}

for (const mode of ['empty', 'conflict'] as const) {
  test('weekly worker stays idle for ' + mode, async t => {
    const { run, calls } = setup(t, mode);
    assert.deepEqual(await run(), { rendered: 0, notified: 0, failed: 0 });
    assert.deepEqual(calls, mode === 'empty' ? [] : ['insert']);
  });
}

for (const count of [1, 2, 10]) {
  test('saves the chosen video IDs in cut order and sends one review link from ' + count + ' eligible sources', async t => {
    const { run, calls, notice, reads, used } = setup(t, 'new', count);
    assert.deepEqual(await run(), { rendered: 1, notified: 1, failed: 0 });
    assert.equal(reads(), 2);
    assert.deepEqual(calls, ['insert', 'clips', 'render', 'upload', 'saved', 'verify', 'notify', 'receipt']);
    assert.equal(notice().get('url'), 'https://content.france94.fr/content/weekly-reels/' + id);
    assert.match(notice().get('message')!, /S50/);
    assert.match(notice().get('message')!, new RegExp(used + ' (source )?video' + (used === 1 ? '' : 's'), 'i'));
    assert.doesNotMatch(notice().toString(), /private-|github|googledrive|story|stories|photo/i);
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

for (const mode of ['stale', 'changed', 'animation-changed', 'image-source'] as const) {
  test('drops ineligible weekly input before upload or notification, ' + mode, async t => {
    const { run, calls, reads } = setup(t, mode);
    assert.deepEqual(await run(), { rendered: 0, notified: 0, failed: 0 });
    const early = mode === 'stale' || mode === 'image-source';
    assert.equal(reads(), early ? 1 : 2);
    assert.deepEqual(calls, early ? ['insert'] : ['insert', 'clips', 'render']);
  });
}

for (const mode of ['empty-cut', 'duplicate', 'foreign', 'wrong-count', 'photo'] as const) {
  test('never stores or sends an invalid video cut, ' + mode, async t => {
    const { run, calls } = setup(t, mode);
    assert.deepEqual(await run(), { rendered: 0, notified: 0, failed: 1 });
    assert.deepEqual(calls, ['insert', 'clips', 'render']);
  });
}

test('withdrawing the weekly animation or footage suppresses the review alert', async t => {
  const { run, calls } = setup(t, 'withdrawn');
  assert.deepEqual(await run(), { rendered: 1, notified: 0, failed: 0 });
  assert.deepEqual(calls, ['insert', 'clips', 'render', 'upload', 'saved', 'verify']);
});

test('rejects missing parts and changed soundtrack bytes before rendering', async () => {
  const { soundtrack } = await import('./prepare-weekly-reels.js');
  const db = (parts: number[]) => createClient('https://db.invalid','test',{
    auth: { persistSession: false },
    global: { fetch: async input => {
      const url = new URL(String(input));
      assert.equal(url.pathname, '/rest/v1/weekly_reel_music');
      assert.equal(url.searchParams.get('order'), 'part.asc');
      assert.match(url.searchParams.get('sha256')!, /^eq\.[a-f0-9]{64}$/);
      return Response.json(parts.map(part => ({part,audio_base64:'YQ=='})));
    } },
  });
  await assert.rejects(soundtrack(db([])), /Missing/);
  await assert.rejects(soundtrack(db([0,2])), /Missing/);
  await assert.rejects(soundtrack(db([0,1])), /Changed/);
});
