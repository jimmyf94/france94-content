import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createClient } from '@supabase/supabase-js';

import { prepareStories, prepareStoryPreviews, storyRecolor, type StoryMatch } from './prepare-strava-stories.js';

test('virtual rides and swims use white while outdoor rides and runs use orange in either layout', () => {
  for (const layout of ['stats', 'recap']) {
    const ink = (discipline: string, color: string, sport_type: string | null = null) =>
      storyRecolor({ discipline, sport_type, filename: 'workout_' + layout + '_' + color + '.png' });
    assert.equal(ink('Cycling', 'white', 'VirtualRide'), undefined);
    assert.equal(ink('Cycling', 'orange', 'VirtualRide'), 'white');
    assert.equal(ink('Cycling', 'black', 'VirtualRide'), 'white');
    assert.equal(ink('Cycling', 'white', 'Ride'), 'orange');
    assert.equal(ink('Swimming', 'white'), undefined);
    assert.equal(ink('Swimming', 'orange'), 'white');
    assert.equal(ink('Swimming', 'black'), 'white');
    for (const discipline of ['Running', 'Cycling']) {
      assert.equal(ink(discipline, 'orange'), undefined);
      assert.equal(ink(discipline, 'white'), 'orange');
    }
  }
});

const id = 'a57b9d1c-24c1-43c5-ab46-e7f0c0cac5ef';
const match: StoryMatch = {
  activity_id: 104, export_revision: 'rev', activity_date: '2026-12-16', discipline: 'Cycling',
  root_id: 'private-root', folder_id: 'folder', overlay_id: 'png', filename: 'private.png',
  asset_id: 'asset', drive_file_id: 'source', media_type: 'video', distance_m: 58006.9,
  id: null, status: null, attempts: null, refresh_requested: false,
};

for (const mode of ['ready', 'taken', 'withdrawn']) {
  test('private Story choices, no extra notifications · ' + mode, async t => {
    const rendered: string[] = [];
    const uploaded: string[] = [];
    const saved: string[] = [];
    t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
      const { host, pathname, searchParams } = new URL(input);
      assert.equal(host, 'db.invalid');
      if (pathname === '/rest/v1/strava_story_options') {
        if (searchParams.has('due')) {
          assert.equal(searchParams.get('limit'), '2');
          return Response.json(['video', 'image'].map(media_type => ({
            ...match, id, media_type, source_key: 'key', asset_id: media_type, sport_type: 'VirtualRide',
          })));
        }
        assert.equal(searchParams.get('selected'), 'eq.false');
        assert.equal(searchParams.get('source_key'), 'eq.key');
        return Response.json(mode === 'withdrawn' ? [] : [{ id }]);
      }
      if (pathname === '/rest/v1/rpc/claim_story_preview') {
        const { p_id, p_key, p_asset } = JSON.parse(String(init.body));
        assert.equal(p_id, id);
        assert.equal(p_key, 'key');
        return Response.json(mode === 'taken' ? null : 'render-' + p_asset);
      }
      if (pathname.startsWith('/storage/v1/object/strava-stories/')) {
        uploaded.push(pathname.split('/').pop()!);
        return Response.json({ Key: 'saved' });
      }
      assert.equal(pathname, '/rest/v1/strava_story_previews');
      assert.deepEqual(JSON.parse(String(init.body)), { ready: true });
      assert.equal(searchParams.get('draft_id'), 'eq.' + id);
      saved.push(searchParams.get('render_id')!);
      return Response.json([{ render_id: 'ready' }]);
    });
    const db = createClient('https://db.invalid', 'test', { auth: { persistSession: false } });
    const result = await prepareStoryPreviews(db, async source => {
      assert.equal(storyRecolor(source), 'white');
      rendered.push(source.asset_id);
      return Buffer.from('overlay composited');
    });
    assert.deepEqual(rendered, mode === 'taken' ? [] : ['video','image']);
    assert.deepEqual(uploaded, mode === 'ready' ? ['render-video.mp4','render-image.jpg'] : []);
    assert.deepEqual(saved, mode === 'ready' ? ['eq.render-video','eq.render-image'] : []);
    assert.deepEqual(result, { rendered: uploaded.length, failed: 0 });
  });
}

function setup(t: TestContext, options: {
  retry?: boolean; refresh?: boolean; taken?: boolean; withdrawn?: boolean; uploadFailed?: boolean; rejected?: boolean;
  missingExport?: boolean;
} = {}) {
  const calls: string[] = [];
  const previous = { ...process.env };
  t.after(() => { process.env = previous; });
  Object.assign(process.env, {
    PUSHOVER_APP_TOKEN: 'test', PUSHOVER_USER_KEY: 'test', GITHUB_REPOSITORY: 'example/content', GITHUB_RUN_ID: '99',
  });
  const row = options.retry || options.refresh
    ? { ...match, id, status: 'ready', attempts: 1, refresh_requested: !!options.refresh } : match;
  const unexpected: string[] = [];
  let notification: URLSearchParams | undefined;
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    const { host, pathname, searchParams } = new URL(input);
    if (host === 'api.pushover.net' && pathname === '/1/messages.json') {
      calls.push('notify');
      notification = init.body as URLSearchParams;
      return Response.json({ status: options.rejected ? 0 : 1 });
    }
    if (host === 'db.invalid') {
      if (pathname === '/rest/v1/workout_overlay_gallery') {
        assert.equal(searchParams.get('id'), 'eq.' + match.activity_id);
        assert.equal(searchParams.get('revision'), 'eq.' + match.export_revision);
        assert.equal(searchParams.get('select'), 'sport_type');
        return Response.json(options.missingExport ? null : { sport_type: 'VirtualRide' });
      }
      if (pathname === '/rest/v1/strava_story_matches') {
        if (searchParams.get('due') === 'eq.true') return Response.json([row]);
        calls.push('verify');
        if (searchParams.get('id') === 'eq.' + id && searchParams.get('status') === 'eq.ready' &&
            searchParams.get('needs_notice') === 'eq.true') {
          return Response.json(options.withdrawn ? [] : [{ id }]);
        }
      }
      if (pathname === '/rest/v1/strava_story_drafts') {
        const body = JSON.parse(String(init.body));
        if (init.method === 'POST') {
          calls.push('reserve');
          if (options.taken) return Response.json({ code: '23505' }, { status: 409 });
          return Response.json([{ id }]);
        }
        if (body.next_attempt_at && searchParams.get('attempts') === 'eq.1') {
          if (options.refresh) assert.equal(body.status, 'ready');
          calls.push('retry');
          return Response.json([{ id }]);
        }
        if (body.status === 'ready' || body.notified_at) {
          if (options.refresh && body.status === 'ready') {
            assert.equal(searchParams.get('status'), 'eq.ready');
            assert.equal(body.refresh_requested, false);
            assert.equal(body.notified_at, null);
          }
          calls.push(body.notified_at ? 'receipt' : 'ready');
          return Response.json({ id });
        }
      }
      if (pathname === '/storage/v1/object/strava-stories/' + id + '.mp4') {
        calls.push('upload');
        if (options.uploadFailed) return Response.json({ error: 'failed' }, { status: 400 });
        return Response.json({ Key: id });
      }
    }
    unexpected.push(host + pathname);
    return new Response(null, { status: 403 });
  });
  t.after(() => assert.deepEqual(unexpected, []));
  const db = createClient('https://db.invalid', 'test', { auth: { persistSession: false } });
  const run = () => prepareStories(db, async source => {
    assert.equal(source.sport_type, 'VirtualRide');
    assert.equal(storyRecolor(source), 'white');
    calls.push('render');
    return Buffer.from('fake mp4');
  });
  return { calls, run, notice: () => notification! };
}

test('one private upload, then a Studio link without Drive or publishing URLs', async t => {
  const { calls, run, notice } = setup(t);
  assert.deepEqual(await run(), { rendered: 1, notified: 1, failed: 0 });
  assert.deepEqual(calls, ['reserve', 'render', 'upload', 'ready', 'verify', 'notify', 'receipt']);
  assert.equal(notice().get('url'), 'https://content.france94.fr/content/stories/' + id);
  assert.equal(notice().get('url_title'), 'Review Story in Studio');
  assert.match(notice().get('message')!, /Cycling · 58.01 km · 2026-12-16/);
  assert.match(notice().get('message')!, /@france94tri and france94\.fr/);
  assert.doesNotMatch(notice().toString(), /private|github|googledrive/);
});

test('a concurrent claim cannot produce duplicate media or pushes', async t => {
  const { calls, run } = setup(t, { taken: true });
  assert.deepEqual(await run(), { rendered: 0, notified: 0, failed: 0 });
  assert.deepEqual(calls, ['reserve']);
});

test('a failed upload never exposes a draft or sends a push', async t => {
  const { calls, run } = setup(t, { uploadFailed: true });
  assert.equal((await run()).failed, 1);
  assert.deepEqual(calls, ['reserve', 'render', 'upload']);
});

test('a withdrawn overlay suppresses a pending alert', async t => {
  const { calls, run } = setup(t, { withdrawn: true });
  assert.equal((await run()).notified, 0);
  assert.deepEqual(calls, ['reserve', 'render', 'upload', 'ready', 'verify']);
});

for (const rejected of [true, false]) {
  test('delivery retries reuse rendered bytes and only record success, rejected=' + rejected, async t => {
    const { calls, run } = setup(t, { retry: true, rejected });
    assert.equal((await run()).notified, rejected ? 0 : 1);
    assert.deepEqual(calls, ['retry', 'verify', 'notify', ...(rejected ? [] : ['receipt'])]);
  });
}

test('a visual refresh keeps the draft ready and alerts only after the new upload', async t => {
  const { calls, run } = setup(t, { refresh: true });
  assert.deepEqual(await run(), { rendered: 1, notified: 1, failed: 0 });
  assert.deepEqual(calls, ['retry', 'render', 'upload', 'ready', 'verify', 'notify', 'receipt']);
});

test('a failed refresh leaves the existing draft and notification intact', async t => {
  const { calls, run } = setup(t, { refresh: true, uploadFailed: true });
  assert.equal((await run()).failed, 1);
  assert.deepEqual(calls, ['retry', 'render', 'upload']);
});

test('a replaced cycling export cannot be rendered using a guessed color', async t => {
  const { calls, run } = setup(t, { refresh: true, missingExport: true });
  assert.equal((await run()).failed, 1);
  assert.deepEqual(calls, ['retry']);
});
