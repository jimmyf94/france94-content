import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createClient } from '@supabase/supabase-js';
import { runStoryPublish } from './strava-story-publish';

const id = '1404c413-4fe4-450a-8310-0bc9f07d318c';
const approval = {
  confirm: true as const, username: 'test.runner', attempts: 2,
  export_revision: 'f6730ef6-71bb-4a56-bc83-eab3e56821d1',
  actor: 'aa97406c-b0dd-48a5-b0bc-707127ea0c21',
};

function setup(t: TestContext) {
  Object.assign(process.env, {
    INSTAGRAM_GRAPH_ACCESS_TOKEN: 'mock-token', INSTAGRAM_BUSINESS_ACCOUNT_ID: '12345',
    INSTAGRAM_GRAPH_API_VERSION: 'v25.0',
  });
  const row: Record<string, unknown> = {
    id, status: 'ready', attempts: approval.attempts, export_revision: approval.export_revision,
    refresh_requested: false, ig_publish_token: null, ig_started_at: null, ig_approved_by: null,
    ig_account_id: null, ig_username: null, ig_container_id: null, ig_submit_at: null,
    ig_media_id: null, ig_published_at: null, ig_tag_failed: null,
  };
  const tasks: Array<() => Promise<void>> = [];
  const ig = { username: approval.username, status: 'FINISHED', reads: 0, unavailable: false, timeout: false, tagFailed: false, withdrawOnUpload: false };
  const media = { visible: true, type: 'video', render: id };
  const writes: string[] = [];
  const submissions: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init: RequestInit) => {
    const { host, pathname, searchParams } = new URL(input);
    if (init.method !== 'GET') writes.push(pathname.split('/').at(-1)!);
    if (host === 'graph.facebook.com') {
      switch (pathname) {
        case '/v25.0/12345': return Response.json({ id: '12345', username: ig.username });
        case '/v25.0/12345/content_publishing_limit': return Response.json({ data: [{ quota_usage: 0 }] });
        case '/v25.0/12345/media':
          assert.deepEqual(JSON.parse(new URLSearchParams(String(init.body)).get('user_tags')!),
            [{ username: 'france94tri', x: .5, y: .78 }]);
          if (ig.withdrawOnUpload) media.visible = false;
          return Response.json({ id: '67890' });
        case '/v25.0/67890':
          ig.reads++;
          if (ig.unavailable) throw new DOMException('No response', 'TimeoutError');
          return Response.json({ id: '67890', status_code: ig.status });
        case '/v25.0/12345/media_publish':
          submissions.push(row.ig_submit_at);
          if (ig.timeout) throw new DOMException('No response', 'TimeoutError');
          return Response.json({ id: '11111', config_issue: ig.tagFailed ? 'USER_TAGGING_FAILURE' : undefined });
      }
    }
    assert.equal(host, 'db.invalid');
    const path = media.type === 'video' ? 'instagram/' + media.render + '-2.mp4' : media.render + '.jpg';
    if (pathname === '/storage/v1/object/sign/strava-stories/' + path) {
      return Response.json({ signedURL: '/object/sign/strava-stories/' + path + '?token=short' });
    }
    // Apply conditional writes atomically so concurrent requests contend for the same row.
    for (const [field, filter] of searchParams) {
      if (field === 'select') continue;
      if (filter === 'is.null' ? row[field] !== null : filter !== 'eq.' + row[field]) return Response.json([]);
    }
    if (pathname === '/rest/v1/strava_story_matches') {
      return Response.json(media.visible ? [{ ...row, media_type: media.type, media_id: media.render }] : []);
    }
    assert.equal(pathname, '/rest/v1/strava_story_drafts');
    if (init.method === 'PATCH') Object.assign(row, JSON.parse(String(init.body)));
    return Response.json([row]);
  });
  const db = createClient('https://db.invalid', 'test', { auth: { persistSession: false, autoRefreshToken: false } });
  const run = (input?: typeof approval, owner = true) => runStoryPublish(db, id, input, owner, {
    defer: task => { tasks.push(task); },
    videoPath: async (_, key, n) => 'instagram/' + key + '-' + n + '.mp4',
  });
  return { row, ig, media, writes, submissions, run, tasks };
}

for (const type of ['video', 'image']) {
  test('approval uses the selected ' + type + ' render with the original draft lock', async t => {
    const { run, media, row, writes } = setup(t);
    media.render = 'db141a9b-0fb1-4031-9c46-cf2951e2caed';
    media.type = type;
    assert.equal((await run(approval)).state, 'published');
    assert.ok(writes.includes(media.render + (type === 'image' ? '.jpg' : '-2.mp4')));
    assert.equal(row.id, id);
    assert.equal(row.status, 'shared');
  });
}

test('checking a ready Story without approval is read-only', async t => {
  const { run, writes } = setup(t);
  const info = await run();
  assert.equal(info.state, 'available');
  assert.equal(info.username, approval.username);
  assert.deepEqual(writes, []);
});

test('only owner approval of the current account and a visible, current preview can send media', async t => {
  const { run, writes, row, media } = setup(t);
  assert.equal((await run(approval, false)).state, 'unavailable');
  for (const change of [{ username: 'different' }, { attempts: 1 }, { export_revision: id }]) {
    const info = await run({ ...approval, ...change });
    assert.equal(info.state, 'unavailable');
    assert.equal(row.ig_publish_token, null);
  }
  media.visible = false;
  assert.equal((await run(approval)).state, 'unavailable');
  assert.deepEqual(writes, []);
});

test('concurrent approvals and a subsequent replay submit only once', async t => {
  const { run, row, writes, submissions } = setup(t);
  const results = await Promise.all([run(approval), run(approval)]);
  assert.ok(results.some(info => info.state === 'published'));
  assert.equal((await run(approval)).state, 'published');
  assert.equal(writes.filter(w => w === 'media').length, 1);
  assert.ok(row.ig_submit_at);
  assert.deepEqual(submissions, [row.ig_submit_at]);
  assert.equal(row.ig_approved_by, approval.actor);
  assert.equal(row.ig_media_id, '11111');
  assert.equal(row.ig_tag_failed, false);
  assert.equal(row.status, 'shared');
});

test('a live Story without the requested tag stays published and displays a warning', async t => {
  const { run, row, ig, submissions } = setup(t);
  ig.tagFailed = true;
  const result = await run(approval);
  assert.equal(result.state, 'published');
  assert.match(result.message ?? '', /mention|tag|france94tri/i);
  assert.equal(row.ig_tag_failed, true);
  assert.equal(row.status, 'shared');
  assert.equal(submissions.length, 1);
});

test('an ambiguous submit remains locked until a read-only Graph check confirms publication', async t => {
  const { run, ig, row, submissions, writes } = setup(t);
  ig.timeout = true;
  assert.equal((await run(approval)).state, 'uncertain');
  assert.ok(row.ig_submit_at);
  assert.ok(row.ig_publish_token);
  assert.equal((await run(approval)).state, 'publishing');
  t.mock.method(Date, 'now', () => Date.parse(String(row.ig_submit_at)) + 20_000);
  assert.equal((await run()).state, 'uncertain');
  ig.status = 'PUBLISHED';
  assert.equal((await run()).state, 'published');
  assert.equal(row.status, 'shared');
  assert.deepEqual(submissions, [row.ig_submit_at]);
  assert.equal(writes.filter(w => w === 'media').length, 1);
});

for (const failure of ['processing error', 'withdrawn media']) {
  test(failure + ' before submission releases the claim without publishing', async t => {
    const { run, ig, row, writes, submissions } = setup(t);
    if (failure === 'processing error') ig.status = 'ERROR';
    else ig.withdrawOnUpload = true;
    assert.equal((await run(approval)).state, 'failed');
    assert.ok(writes.includes('media'));
    assert.equal(row.status, 'ready');
    assert.equal(row.ig_submit_at, null);
    assert.equal(row.ig_publish_token, null);
    assert.deepEqual(submissions, []);
  });
}

function skipMinutes(t: TestContext) {
  let time = Date.now();
  t.mock.method(Date, 'now', () => time);
  t.mock.method(globalThis, 'setTimeout', (callback: () => void, ms: number) => {
    assert.equal(ms, 60_000);
    time += ms;
    callback();
  });
}

test('a photo that needs a few seconds still posts promptly with a native tag', async t => {
  const { ig, media, run, submissions, tasks } = setup(t);
  media.type = 'image';
  ig.status = 'IN_PROGRESS';
  t.mock.method(globalThis, 'setTimeout', (callback: () => void, ms: number) => {
    assert.equal(ms, 3000);
    ig.status = 'FINISHED';
    callback();
  });
  assert.equal((await run(approval)).state, 'published');
  assert.equal(ig.reads, 2);
  assert.equal(tasks.length, 0);
  assert.equal(submissions.length, 1);
});

test('a video still processing after the old timeout completes on the same approved upload after the response', async t => {
  const { ig, row, run, tasks, submissions, writes } = setup(t);
  skipMinutes(t);
  ig.status = 'IN_PROGRESS';
  assert.equal((await run(approval)).state, 'publishing');
  assert.equal(row.ig_container_id, '67890');
  assert.equal(row.ig_submit_at, null);
  assert.equal((await run()).state, 'publishing');
  assert.equal((await run(approval)).state, 'publishing');
  assert.equal(tasks.length, 1);
  assert.equal(ig.reads, 1);
  assert.deepEqual(submissions, []);
  ig.status = 'FINISHED';
  await tasks[0]();
  assert.equal((await run()).state, 'published');
  assert.equal(ig.reads, 2);
  assert.equal(writes.filter(w => w === 'media').length, 1);
  assert.deepEqual(submissions, [row.ig_submit_at]);
});

for (const reason of ['account', 'visibility', 'revision', 'actor', 'expired', 'changed claim', 'slow']) {
  test('deferred Story cannot submit after ' + reason, async t => {
    const { ig, media, row, run, tasks, submissions } = setup(t);
    skipMinutes(t);
    ig.status = 'IN_PROGRESS';
    assert.equal((await run(approval)).state, 'publishing');
    if (reason !== 'slow') ig.status = 'FINISHED';
    if (reason === 'account') ig.username = 'other';
    if (reason === 'visibility') media.visible = false;
    if (reason === 'revision') row.attempts = 3;
    if (reason === 'actor') row.ig_approved_by = 'changed';
    if (reason === 'expired') ig.status = 'EXPIRED';
    if (reason === 'changed claim') row.ig_publish_token = 'new-claim';
    await tasks[0]();
    assert.deepEqual(submissions, []);
    assert.equal(row.ig_submit_at, null);
    assert.equal(row.ig_publish_token, reason === 'changed claim' ? 'new-claim' : null);
    if (reason === 'slow') assert.equal(ig.reads, 5);
  });
}

test('a transient status error can recover, while a lost submit response never retries', async t => {
  const { ig, row, run, tasks, submissions } = setup(t);
  skipMinutes(t);
  ig.unavailable = true;
  assert.equal((await run(approval)).state, 'publishing');
  ig.unavailable = false;
  ig.timeout = true;
  await tasks[0]();
  assert.ok(row.ig_submit_at);
  ig.status = 'PUBLISHED';
  assert.equal((await run()).state, 'published');
  assert.equal((await run(approval)).state, 'published');
  assert.equal(tasks.length, 1);
  assert.equal(submissions.length, 1);
});
