import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { importSummary, reportImport, sendPushover } from './notify-ingest.ts';

const auth = { PUSHOVER_APP_TOKEN: 'app-test', PUSHOVER_USER_KEY: 'user-test' };
const notice = { title: 'France94', message: 'Import complete' };

test('quiet runs are silent and active imports share only the counts', () => {
  assert.equal(importSummary({ ingested: 0, processed: 0 }), null);
  const counts = { ingested: 2, processed: 1, error: 'private details', filename: 'private picture' };
  assert.deepEqual(importSummary(counts), {
    title: 'France94 · Import complete', message: '2 new · 1 processed.',
  });
});

test('partial imports and geocoding warnings are distinct from successful runs', () => {
  for (const reason of ['max_passes', 'max_runtime']) {
    assert.match(importSummary({ ingested: 4, processed: 1, asset_stop_reason: reason })!.message, /resume/);
  }
  assert.match(importSummary({ ingested: 0, processed: 0, geocode_failed: 1 })!.title, /attention/);
  assert.match(importSummary({ ingested: 0, processed: 0, asset_stop_reason: 'no_progress' })!.title, /attention/);
});

test('a missing key never produces a network request', async t => {
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json({status: 1}));
  assert.equal(await sendPushover(notice, { PUSHOVER_USER_KEY: auth.PUSHOVER_USER_KEY }), 'disabled');
  assert.equal(await sendPushover(notice, { PUSHOVER_APP_TOKEN: auth.PUSHOVER_APP_TOKEN }), 'disabled');
  assert.equal(request.mock.callCount(), 0);
});

test('Pushover receives a bounded POST with the GitHub run link', async t => {
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json({status: 1}));
  const result = await sendPushover(notice, {...auth, GITHUB_REPOSITORY:'owner/repo', GITHUB_RUN_ID:'12'});
  assert.equal(result, 'sent');
  assert.equal(request.mock.callCount(), 1);
  const [url, options] = request.mock.calls[0].arguments as unknown as [string, RequestInit];
  assert.equal(url,'https://api.pushover.net/1/messages.json');
  assert.equal(options.method, 'POST');
  assert.equal(options.redirect, 'error');
  assert.ok(options.signal);
  assert.deepEqual(Object.fromEntries(options.body as URLSearchParams), {
    token:'app-test', user:'user-test', ...notice, url:'https://github.com/owner/repo/actions/runs/12',
    url_title:'View import run',
  });
});

test('network and API failures never abort ingestion', async t => {
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json({status: 0}));
  assert.equal(await sendPushover(notice, auth), 'rejected');
  request.mock.mockImplementation(async () => new Response('error', {status: 503}));
  assert.equal(await sendPushover(notice, auth), 'unavailable');
  request.mock.mockImplementation(async () => { throw new Error('test network failure'); });
  assert.equal(await sendPushover(notice, auth), 'unavailable');
});

test('Actions hands off one notice and leaves failures to the workflow', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'f94-notice-'));
  const output = join(dir, 'output');
  const previous = {...process.env};
  t.after(() => {
    process.env = previous;
    rmSync(dir, {recursive:true, force:true});
  });
  Object.assign(process.env, auth, { GITHUB_ACTIONS:'true', GITHUB_OUTPUT:output });
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json({status:1}));
  await reportImport({ingested:0, processed:0});
  await reportImport('failed');
  const counts = {ingested:1, processed:1};
  await reportImport(counts);
  assert.equal(readFileSync(output,'utf8'), `notice=${JSON.stringify(importSummary(counts))}\n`);
  assert.equal(request.mock.callCount(), 0);
});
