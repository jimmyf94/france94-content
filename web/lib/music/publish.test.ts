import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createClient } from '@supabase/supabase-js';
import { publishMusicReel } from './publish';

const approval = {
  id: 'b6f556f3-37d1-4bbe-a696-a3861f169854', actor: 'aa97406c-b0dd-48a5-b0bc-707127ea0c21',
  attempts: 2, audioId: '61111112222333333', username: 'test.runner', caption: 'Test edit', confirm: true as const,
};

function setup(t: TestContext) {
  Object.assign(process.env, {
    INSTAGRAM_GRAPH_ACCESS_TOKEN: 'test-token', INSTAGRAM_BUSINESS_ACCOUNT_ID: '12345',
    INSTAGRAM_GRAPH_API_VERSION: 'v25.0',
  });
  const { id, attempts, actor, audioId } = approval;
  const row: Record<string, unknown> = {
    id, attempts, status: 'ready', music_claim: null, music_started_at: null,
    music_submit_at: null, music_media_id: null,
  };
  const pick: Record<string, unknown> = {
    user_id: actor, reel_id: id, attempts, provider: 'instagram', track_id: audioId, cue_ms: null,
  };
  const silent = 'weekly-reels/' + id + '-' + attempts + '-silent.mp4';
  const ig = {
    username: approval.username, track: audioId, status: 'FINISHED', timeout: false,
    visible: true, loseReceipt: false, onUpload: () => {}, onExport: () => {},
  };
  const containers: URLSearchParams[] = [];
  const submissions: unknown[] = [];
  const signatures: string[] = [];
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL, init: RequestInit) => {
    const { host, pathname, searchParams } = new URL(input);
    requests.push(pathname);
    if (host === 'graph.facebook.com') {
      switch (pathname) {
        case '/v25.0/12345': return Response.json({ id: '12345', username: ig.username });
        case '/v25.0/12345/content_publishing_limit': return Response.json({ data: [{ quota_usage: 0 }] });
        case '/v25.0/' + audioId: return Response.json({ audio_id: ig.track, title: 'Test' });
        case '/v25.0/12345/media':
          containers.push(new URLSearchParams(String(init.body)));
          ig.onUpload();
          return Response.json({ id: '67890' });
        case '/v25.0/67890': return Response.json({ status_code: ig.status });
        case '/v25.0/12345/media_publish':
          submissions.push([row.music_submit_at, String(init.body)]);
          if (ig.timeout) throw new DOMException('No response', 'TimeoutError');
          return Response.json({ id: '11111' });
      }
    }
    assert.equal(host, 'db.invalid');
    if (pathname === '/storage/v1/object/' + silent && init.method === 'HEAD') {
      ig.onExport();
      return new Response(null);
    }
    if (pathname === '/storage/v1/object/sign/' + silent) {
      signatures.push(pathname);
      return Response.json({ signedURL: '/object/sign/' + silent + '?token=private' });
    }
    const selected = pathname === '/rest/v1/studio_music_picks' ? pick : row;
    for (const [field, filter] of searchParams) {
      if (field === 'select') continue;
      const value = selected[field];
      const match = filter === 'is.null' ? value === null :
        filter.startsWith('lt.') ? String(value) < filter.slice(3) : filter === 'eq.' + value;
      if (!match) return Response.json([]);
    }
    if (pathname === '/rest/v1/weekly_reel_reviews') return Response.json(ig.visible ? [row] : []);
    if (selected === pick) return Response.json([pick]);
    assert.equal(pathname, '/rest/v1/weekly_reel_drafts');
    if (init.method === 'PATCH') {
      const patch = JSON.parse(String(init.body));
      if (ig.loseReceipt && patch.music_media_id) return Response.json([], { status: 409 });
      Object.assign(row, patch);
    }
    return Response.json([row]);
  });
  const db = createClient('https://db.invalid', 'test', { auth: { persistSession: false, autoRefreshToken: false } });
  const run = (input = approval) => publishMusicReel(db, input);
  return { row, pick, ig, requests, signatures, containers, submissions, run };
}

test('posting requires explicit approval, exact audio ID, actor, account, visible Reel and revision', async t => {
  const { run, row, pick, requests, ig, signatures, containers } = setup(t);
  assert.equal((await run({ ...approval, confirm: false as unknown as true })).state, 'failed');
  assert.equal(requests.length, 0);
  for (const change of [{ actor: approval.id }, { username: 'changed' }, { attempts: 3 }, { audioId: '123' }]) {
    assert.equal((await run({ ...approval, ...change })).state, 'failed');
  }
  ig.visible = false;
  assert.equal((await run()).state, 'failed');
  ig.visible = true;
  ig.track = '54321';
  assert.equal((await run()).state, 'failed');
  ig.track = approval.audioId;
  pick.provider = 'epidemic';
  assert.equal((await run()).state, 'failed');
  assert.equal(row.music_claim, null);
  assert.deepEqual(signatures, []);
  assert.deepEqual(containers, []);
});

test('direct posting of an edited cue is blocked before export or Instagram calls, even at zero', async t => {
  const { pick, row, run, requests, signatures } = setup(t);
  for (const cue of [0, 12000, undefined]) {
    pick.cue_ms = cue;
    assert.equal((await run()).state, 'failed');
  }
  assert.ok(requests.every(path => path.startsWith('/rest/v1/')));
  assert.deepEqual(signatures, []);
  assert.equal(row.music_claim, null);
});

test('one approved upload uses only the silent file, attaches Meta audio and records one publication', async t => {
  const { run, containers, row, submissions } = setup(t);
  const attempts = await Promise.all([run(), run()]);
  assert.ok(attempts.some(r => r.state === 'published'));
  assert.equal((await run()).state, 'published');
  assert.equal(containers.length, 1);
  const body = containers[0];
  assert.equal(body.get('caption'), approval.caption);
  assert.equal(body.get('media_type'), 'REELS');
  assert.match(body.get('video_url')!, /-2-silent\.mp4\?token=private$/);
  assert.deepEqual(JSON.parse(body.get('audio_configuration')!), { audio_id: approval.audioId, audio_volume: 100 });
  assert.equal(row.status, 'shared');
  assert.ok(row.reviewed_at && row.music_claim && row.music_started_at && row.music_submit_at);
  assert.equal(row.music_media_id, '11111');
  assert.deepEqual(submissions, [[row.music_submit_at, 'creation_id=67890']]);
});

test('withdrawing the draft during silent export prevents even a signed URL', async t => {
  const { run, ig, signatures, row } = setup(t);
  ig.onExport = () => { ig.visible = false; };
  assert.equal((await run()).state, 'failed');
  assert.deepEqual(signatures, []);
  assert.equal(row.music_claim, null);
});

for (const stage of ['privacy', 'pick', 'cue', 'account', 'processing']) {
  test('abort before submission if ' + stage + ' changes after upload', async t => {
    const { run, row, ig, pick, containers, submissions } = setup(t);
    ig.onUpload = () => {
      if (stage === 'privacy') ig.visible = false;
      if (stage === 'pick') pick.track_id = '5';
      if (stage === 'cue') pick.cue_ms = 0;
      if (stage === 'account') ig.username = 'changed';
      if (stage === 'processing') ig.status = 'ERROR';
    };
    assert.equal((await run()).state, 'failed');
    assert.equal(containers.length, 1);
    assert.deepEqual(submissions, []);
    assert.equal(row.music_claim, null);
    assert.equal(row.music_submit_at, null);
  });
}

for (const failure of ['timeout', 'loseReceipt'] as const) {
  test('no replay after ' + failure + ' even if the original claim expires', async t => {
    const { run, ig, row, submissions } = setup(t);
    ig[failure] = true;
    assert.equal((await run()).state, 'uncertain');
    assert.ok(row.music_claim && row.music_submit_at);
    row.music_started_at = '2020-01-01T00:00:00.000Z';
    assert.equal((await run()).state, 'uncertain');
    assert.equal(submissions.length, 1);
  });
}

test('only a stale claim that never reached submission may be replaced', async t => {
  const { run, row, containers } = setup(t);
  row.music_claim = approval.id;
  row.music_started_at = new Date().toISOString();
  assert.equal((await run()).state, 'uncertain');
  assert.equal(containers.length, 0);
  row.music_started_at = '2020-01-01T00:00:00.000Z';
  assert.equal((await run()).state, 'published');
  assert.notEqual(row.music_claim, approval.id);
});

test('an unexpected PUBLISHED container is sealed without a second submission', async t => {
  const { run, row, ig, submissions, containers } = setup(t);
  ig.status = 'PUBLISHED';
  assert.equal((await run()).state, 'uncertain');
  assert.ok(row.music_submit_at);
  assert.equal((await run()).state, 'uncertain');
  assert.equal(containers.length, 1);
  assert.deepEqual(submissions, []);
});
