import assert from 'node:assert/strict';
import test from 'node:test';
import type { drive_v3 } from 'googleapis';
import { buildInsertRow, checkDriveFolders, isIngestMedia, listDriveFiles } from './ingest-drive-content.js';
import { isProviderBlocker, parseGeminiJson, parseGeminiVideoFullJson } from './analyze-content-assets.js';
import { moveInboxFile } from './process-analyzed-assets.js';
import { getModelRoute } from './lib/ai/model-routes.js';
import { mergeResolvedRouteForPreview } from './lib/ai/model-route-resolve.js';

const folder = 'application/vnd.google-apps.folder';
const params = { driveFileId: 'original', newName: 'bike_001.heic', inboxFolderId: 'in', processedFolderId: 'out' };

test('HEIC keeps original identity, checksum, date and extension', () => {
  const file = {
    id: 'original', name: 'IMG_1234.HEIC', mimeType: 'application/octet-stream',
    parents: ['in'], md5Checksum: 'abc', imageMediaMetadata: { time: '2026:12:15 09:00:00' },
  };
  assert.ok(isIngestMedia(file));
  const row = buildInsertRow(file, 'new');
  assert.equal(row.drive_file_id, file.id);
  assert.equal(row.original_format, 'heic');
  assert.equal(row.mime_type, 'image/heic');
  assert.equal(row.file_extension, 'heic');
  assert.equal(row.checksum, 'abc');
  assert.equal(row.capture_time, '2026-12-15T09:00:00.000Z');
});

test('scans all shared drive pages, leaving folders and native documents alone', async () => {
  const drive = { files: { list: async (args: drive_v3.Params$Resource$Files$List) => {
    assert.equal(args.supportsAllDrives, true);
    assert.equal(args.includeItemsFromAllDrives, true);
    return { data: args.pageToken
      ? {files: [{ mimeType: 'image/jpeg' }, { mimeType: 'application/vnd.google-apps.vid' }]}
      : {files: [{ mimeType: folder }, { mimeType: 'video/quicktime' }], nextPageToken: 'next'} };
  } } } as unknown as drive_v3.Drive;
  const files = await listDriveFiles(drive, 'in');
  assert.deepEqual(files.filter(isIngestMedia).map(f => f.mimeType), ['video/quicktime', 'image/jpeg']);
});

test('preflight accepts shared drive capabilities and rejects invalid destinations', async () => {
  const drive = { files: { get: async ({fileId}: {fileId:string}) => ({data: {
    mimeType: folder, capabilities: {canListChildren:true, canAddChildren:fileId === 'out',
      canMoveChildrenWithinDrive:fileId === 'in'},
  }}) }} as unknown as drive_v3.Drive;
  await checkDriveFolders(drive, 'in', 'out');
  await assert.rejects(checkDriveFolders(drive, 'in', 'in'), /different/);
  await assert.rejects(checkDriveFolders(drive, 'in', 'readonly'), /destination/);
});

test('moves the original once, reconciles after DB failure, refuses unrelated folders', async () => {
  let parents = ['in'];
  let name = 'IMG.HEIC';
  let calls = 0;
  const drive = { files: {
    get: async () => ({data: {name, parents}}),
    update: async (req: drive_v3.Params$Resource$Files$Update) => {
      calls++;
      assert.equal(req.fileId, params.driveFileId);
      assert.equal(req.removeParents, 'in');
      assert.equal(req.addParents, 'out');
      assert.equal(req.requestBody?.name, params.newName);
      name = params.newName;
      parents = ['out'];
      return {data:{name, parents}};
    },
  }} as unknown as drive_v3.Drive;
  assert.equal(await moveInboxFile(drive, params), params.newName);
  assert.equal(await moveInboxFile(drive, {...params, prefix:'bike', newName:'bike_002.heic'}), params.newName);
  parents = ['other'];
  await assert.rejects(moveInboxFile(drive, params), /no longer/);
  assert.equal(calls, 1);
});

test('detects quota, API access and model issues without treating bad media as a global failure', () => {
  for (const error of [{ status: 429 }, new Error('API_KEY_INVALID'), new Error('models/old is not found'),
    new Error('billing disabled'), {code: 503}]) assert.ok(isProviderBlocker(error));
  assert.equal(isProviderBlocker(new Error('Invalid full-video analysis schema')), false);
});

test('retired database model does not override the working image route', () => {
  const base = getModelRoute('asset_analysis_image');
  const route = mergeResolvedRouteForPreview(base, {operation:base.operation, model:'gemini-3.1-flash-lite-preview',
    temperature:1, max_output_tokens:4096, use_cache:false, require_json:true, thinking_level:null});
  assert.equal(route.model, base.model);
  assert.ok(!route.model.endsWith('-preview'));
});

test('HEIC replacement verifies readable bytes, keeps ID, and supports interrupted retries', async () => {
  const { createHash } = await import('node:crypto');
  const { default: sharp } = await import('sharp');
  const { saveJpegRevision } = await import('./lib/heic-normalize.js');
  const source = Buffer.from('source');
  const jpeg = await sharp({create:{width:64,height:64,channels:3,background:'red'}}).jpeg().toBuffer();
  const md5 = (data: Buffer) => createHash('md5').update(data).digest('hex');
  let file = { id:'same', parents:['in'], mimeType:'image/heic', name:'123.HEIC', md5Checksum:md5(source), size:String(source.length) };
  let uploads = 0;
  const drive = { files: {
    get: async () => ({data:file}),
    update: async (req: drive_v3.Params$Resource$Files$Update) => {
      uploads++;
      assert.equal(req.fileId, file.id);
      assert.equal(req.requestBody?.name, '123.jpg');
      file = {...file, mimeType:'image/jpeg', name:'123.jpg', md5Checksum:md5(jpeg), size:String(jpeg.length)};
      return {data:file};
    },
  }} as unknown as drive_v3.Drive;
  await assert.rejects(saveJpegRevision(drive, file.id, 'in', source, Buffer.from('invalid')));
  await assert.rejects(saveJpegRevision(drive, file.id, 'in', Buffer.from('other'), jpeg), /changed/);
  assert.equal(uploads, 0);
  const revision = await saveJpegRevision(drive, file.id, 'in', source, jpeg);
  assert.equal(revision.current_filename, '123.jpg');
  assert.equal(revision.checksum, md5(jpeg));
  assert.deepEqual(await saveJpegRevision(drive, file.id, 'in', jpeg, jpeg), revision);
  assert.equal(uploads, 1);
});

test('missing display titles use the validated slug without weakening required analysis fields', () => {
  const result = {
    suggested_filename_core: 'morning-swim', activity: 'swim', content_lane: 'reel',
    visual_summary: 'Training', semantic_summary: 'Swimming', transcript: '', tags: [],
    quality_score: 7, human_score: 8, mission_score: 8, sponsor_safety_score: 9,
    publish_recommendation: 'save_for_later',
  };
  assert.equal(parseGeminiJson(JSON.stringify(result)).suggested_title, 'Morning swim');
  assert.equal(parseGeminiVideoFullJson(JSON.stringify({...result, clips: []})).suggested_title, 'Morning swim');
  assert.equal(parseGeminiJson(JSON.stringify({...result, suggested_title: 'Pool'})).suggested_title, 'Pool');
  assert.throws(() => parseGeminiJson(JSON.stringify({...result, activity: 'invalid'})), /Invalid analysis/);
  assert.throws(() => parseGeminiJson(JSON.stringify({...result, suggested_filename_core: 'invalid slug'})), /Invalid analysis/);
});
