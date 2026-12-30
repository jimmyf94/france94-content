import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { dispatchGithubWorkflow, recoverQueuedIngest } from './github-dispatch.js';

const now = Date.parse('2026-01-02T12:00:00Z');
const run = {
  id: 52_000_000_001, created_at: '2026-01-02T11:45:00Z', head_branch: 'main',
  repository: { full_name: 'example/content' }, path: '.github/workflows/auto-ingest.yml',
  event: 'workflow_dispatch', run_attempt: 1, status: 'queued',
};
const tick = {
  name: 'tick', run_id: run.id, run_attempt: 1, status: 'queued',
  steps: [], runner_id: null, runner_name: null,
};
const jobs = { total_count: 2, jobs: [tick, { name: 'notification', conclusion: 'skipped' }] };
const path = `/repos/example/content/actions/runs/${run.id}`;

function mockGithub(t: TestContext) {
  Object.assign(process.env, { GH_REPOSITORY: 'example/content', GH_DISPATCH_TOKEN: 'test', GH_DISPATCH_REF: 'main' });
  const replies: unknown[] = [];
  const calls: string[] = [];
  const bodies: unknown[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push(`${init.method} ${new URL(url).pathname}`);
    if (init.body) bodies.push(JSON.parse(String(init.body)));
    const reply = replies.shift();
    if (reply instanceof Error) throw reply;
    return reply instanceof Response ? reply : Response.json(reply);
  });
  return { replies, calls, bodies };
}

test('only automatic asset dispatches request and record their exact run ID', async t => {
  const { replies, bodies } = mockGithub(t);
  const automatic = { stage: 'assets_only', trigger: 'new_media' };
  replies.push({ workflow_run_id: run.id }, new Response(null, { status: 204 }), { workflow_run_id: -1 }, {}, {}, {});
  assert.deepEqual(await dispatchGithubWorkflow('auto-ingest.yml', automatic), { ok: true, runId: run.id });
  assert.deepEqual(await dispatchGithubWorkflow('auto-ingest.yml', automatic), { ok: true });
  assert.deepEqual(await dispatchGithubWorkflow('auto-ingest.yml', automatic), { ok: true });
  await dispatchGithubWorkflow('auto-ingest.yml', { stage: 'assets_only' });
  await dispatchGithubWorkflow('auto-ingest.yml', { stage: 'check_failed' });
  await dispatchGithubWorkflow('strava-stories.yml');
  assert.deepEqual(bodies, [
    ...Array(3).fill({ ref: 'main', inputs: automatic, return_run_details: true }),
    { ref: 'main', inputs: { stage: 'assets_only' } }, { ref: 'main', inputs: { stage: 'check_failed' } }, { ref: 'main' },
  ]);
});

test('a queued, unassigned first attempt is rechecked and cancelled at 15 minutes', async t => {
  const { replies, calls } = mockGithub(t);
  for (const list of [jobs, { total_count: 1, jobs: [{ ...tick, runner_id: 0, runner_name: '' }] }]) {
    replies.push(run, list, run, new Response(null, { status: 202 }));
    assert.equal(await recoverQueuedIngest(run.id, now), 'cancel_requested');
    assert.deepEqual(calls.splice(0), [`GET ${path}`, `GET ${path}/jobs`, `GET ${path}`, `POST ${path}/cancel`]);
  }
});

test('pending retries require a queued tick, skipped notification and unchanged run status', async t => {
  const { replies, calls } = mockGithub(t);
  const pending = { ...run, status: 'pending' };
  const retryJobs = { total_count: 2, jobs: [{ ...tick, runner_id: 0, runner_name: '' }, jobs.jobs[1]] };
  replies.push(pending, { total_count: 0, jobs: [] }, pending, { total_count: 1, jobs: [tick] },
    pending, retryJobs, run, pending, retryJobs, pending, new Response(null, { status: 202 }));
  for (let i = 0; i < 3; i++) assert.equal(await recoverQueuedIngest(run.id, now), 'active');
  assert.ok(calls.splice(0).every(call => call.startsWith('GET ')));
  assert.equal(await recoverQueuedIngest(run.id, now), 'cancel_requested');
  assert.deepEqual(calls, [`GET ${path}`, `GET ${path}/jobs`, `GET ${path}`, `POST ${path}/cancel`]);
});

test('young, running, completed and mismatched runs are never cancelled', async t => {
  const { replies, calls } = mockGithub(t);
  assert.equal(await recoverQueuedIngest(-1, now), 'unknown');
  assert.equal(calls.length, 0);
  replies.push(run, { ...run, status: 'pending' }, { ...run, status: 'in_progress' }, { ...run, status: 'completed' });
  assert.equal(await recoverQueuedIngest(run.id, now - 1), 'active');
  assert.equal(await recoverQueuedIngest(run.id, now - 1), 'active');
  assert.equal(await recoverQueuedIngest(run.id, now), 'active');
  assert.equal(await recoverQueuedIngest(run.id, now), 'finished');
  for (const mismatch of [
    { id: 4 }, { repository: { full_name: 'other/content' } }, { head_branch: 'dev' },
    { path: '.github/workflows/render-reels.yml' }, { event: 'push' }, { run_attempt: 2 }, { created_at: 'invalid' },
  ]) {
    replies.push({ ...run, ...mismatch });
    assert.equal(await recoverQueuedIngest(run.id, now), 'unknown');
  }
  assert.ok(calls.every(call => call === `GET ${path}`));
});

test('never cancel assigned, started, incomplete or changed jobs', async t => {
  const { replies, calls } = mockGithub(t);
  for (const activity of [{ runner_id: 7 }, { runner_name: 'ubuntu' }, { steps: [{}] }, { status: 'in_progress' }]) {
    replies.push(run, { total_count: 1, jobs: [{ ...tick, ...activity }] });
    assert.equal(await recoverQueuedIngest(run.id, now), 'active');
  }
  replies.push(run, { total_count: 1, jobs: [] }, run, jobs, { ...run, status: 'in_progress' });
  assert.equal(await recoverQueuedIngest(run.id, now), 'unknown');
  assert.equal(await recoverQueuedIngest(run.id, now), 'active');
  assert.ok(calls.every(call => call.startsWith('GET ')));
});

test('API failures and cancellation conflicts fail closed without force or retry', async t => {
  const { replies, calls } = mockGithub(t);
  replies.push(new Error('timeout'), run, new Response(null, { status: 403 }), run, jobs, run, new Response(null, { status: 409 }));
  for (let i = 0; i < 3; i++) assert.equal(await recoverQueuedIngest(run.id, now), 'unknown');
  assert.deepEqual(calls.filter(call => call.startsWith('POST ')), [`POST ${path}/cancel`]);
});
