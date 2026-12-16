import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { importSummary, reportImport, sendPushover, takeRunnerNotice, type ImportAsset } from './notify-ingest.ts';

const auth = { PUSHOVER_APP_TOKEN: 'app-test', PUSHOVER_USER_KEY: 'user-test' };
const notice = { title: 'France94', message: 'Import complete' };
const folders = { GOOGLE_DRIVE_PROCESSED_RAW_FOLDER_ID: 'done', GOOGLE_DRIVE_FOLDER_ID: 'inbox' };
const clip: ImportAsset = {
  drive_file_id: 'clip-123', media_type: 'video', status: 'processed',
  file_size: '51721706', duration_seconds: '23.54', suggested_title: 'Morning ride',
  geo_locality: 'Dénia', activity: 'bike', content_lane: 'reel', quality_score: '7',
};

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
  Object.assign(process.env, auth, { GITHUB_ACTIONS:'true', GITHUB_OUTPUT:output, RUNNER_TEMP:dir });
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json({status:1}));
  await reportImport({ingested:0, processed:0});
  await reportImport('failed');
  const counts = {ingested:1, processed:1};
  await reportImport(counts, [clip]);
  assert.equal(readFileSync(output,'utf8'), 'notice=true\n');
  assert.equal(statSync(join(dir, 'france94-import-notice.json')).mode & 0o777, 0o600);
  assert.deepEqual(takeRunnerNotice(), importSummary(counts, [clip]));
  assert.equal(takeRunnerNotice(), null);
  await reportImport('failed', [clip]);
  assert.match(takeRunnerNotice()!.title, /failed/);
  assert.equal(request.mock.callCount(), 0);
});

test('one processed file has a native iOS Drive action and a tappable HTTPS title', async t => {
  const request = t.mock.method(globalThis, 'fetch', async () => Response.json({status: 1}));
  const single = importSummary({ingested: 1, processed: 1}, [clip], folders)!;
  await sendPushover(single, {...auth, GITHUB_REPOSITORY:'owner/repo', GITHUB_RUN_ID:'12'});
  const [, options] = request.mock.calls[0].arguments as unknown as [string, RequestInit];
  const body = options.body as URLSearchParams;
  assert.equal(body.get('url'), 'googledrive://https://drive.google.com/file/d/clip-123/view');
  assert.equal(body.get('url_title'), 'Open in Google Drive');
  assert.equal(body.get('html'), '1');
  const message = body.get('message')!;
  assert.ok(message.includes('<a href="https://drive.google.com/file/d/clip-123/view">Morning ride</a>'));
  for (const piece of ['1 video', 'Bike', 'Reel', '0:24', '51.7 MB', 'AI 7/10', 'Dénia']) {
    assert.ok(message.includes(piece), piece);
  }
  assert.ok(!message.includes('github.com'));
});

test('batch summary links each preview and opens the destination, including resumed assets', () => {
  const photo = { drive_file_id: 'photo', status: 'processed', media_type: 'image', file_size: 431390 };
  const audio = { drive_file_id: 'sound', status: 'processed', media_type: 'audio', file_size: 5000000 };
  const batch = importSummary({ingested: 1, processed: 3}, [photo, clip, audio], folders)!;
  assert.equal(batch.driveUrl, 'https://drive.google.com/drive/folders/done');
  assert.equal(batch.driveLabel, 'Open Processed in Google Drive');
  assert.ok(batch.message.includes('1 photo · 1 video · 1 audio file · 57.2 MB'));
  assert.ok(batch.message.includes('1 new · 3 processed'));
  for (const id of ['photo', 'clip-123', 'sound']) assert.ok(batch.message.includes('/file/d/' + id + '/view'));
});

test('duplicates remain in the inbox and are excluded from new asset counts', () => {
  const duplicate = { ...clip, status: 'duplicate' };
  const batch = importSummary({ingested: 2, processed: 0}, [duplicate, {...duplicate, drive_file_id: 'dup2'}], folders)!;
  assert.ok(batch.message.includes('0 new · 0 processed'));
  assert.ok(batch.message.includes('2 duplicates left in the inbox'));
  assert.equal(batch.driveUrl, 'https://drive.google.com/drive/folders/inbox');
  assert.match(batch.title, /Duplicate/);
});

test('missing metadata and untrusted text cannot inject links, credentials, or raw errors', () => {
  const hostile = {
    ...clip, drive_file_id: 'bad"/?id=private', quality_score: null, duration_seconds: null, file_size: null,
    suggested_title: 'A & B\n<a href="bad">test</a>', geo_locality: '<b>town</b>',
    error_message: 'SECRET', original_filename: 'SECRET', drive_web_view_link: 'https://bad.invalid',
  };
  const result = importSummary('failed', [hostile], folders)!;
  assert.ok(result.message.includes('A &amp; B &lt;a'));
  assert.ok(result.message.includes('&lt;b&gt;town'));
  assert.doesNotMatch(result.message, /SECRET|private|<b>|bad.invalid|AI |NaN|0:00|<a href="bad"/);
  assert.equal(result.driveUrl, 'https://drive.google.com/drive/folders/done');
});

test('large runs keep complete links and stay under the Pushover limit', () => {
  const assets = Array.from({length: 120}, (_, i) => ({...clip, drive_file_id: 'asset_' + i,
    suggested_title: '🚲 & <'.repeat(100), geo_locality: '>'.repeat(100)}));
  const result = importSummary({ingested:120, processed:120, asset_stop_reason:'max_runtime'}, assets, folders)!;
  assert.ok(result.message.length <= 1024);
  assert.ok(result.message.includes('resume'));
  const shown = result.message.match(/file\/d\//g)?.length ?? 0;
  assert.ok(shown >= 1 && shown <= 3);
  assert.equal(result.message.match(/<\/a>/g)?.length, shown + 1);
  assert.ok(result.message.endsWith('+' + (120 - shown) + ' more'));
});
