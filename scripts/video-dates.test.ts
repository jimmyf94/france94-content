import assert from 'node:assert/strict';
import test from 'node:test';
import { cameraCorrection } from './backfill-video-dates.js';
import { videoDates } from './lib/video-preprocess.js';
import { filenameDate } from './process-analyzed-assets.js';

const key = 'com.apple.quicktime.creationdate';
const creation_time = '2026-12-15T10:52:11.000000Z';
const original = '2026-08-08T00:12:34+0200';
const file = {
  capture_time: creation_time,
  final_filename: '2026-12-15_12345_village_bike_test_reel_A_003.mov',
  metadata_raw: { md5Checksum: 'abc' },
};
const camera = videoDates({ format: { tags: { creation_time, [key]: original } } });

test('iPhone capture outranks export time, retaining the local day across midnight', () => {
  assert.equal(camera.captureTime, '2026-08-07T22:12:34.000Z');
  const fixed = cameraCorrection(file, camera)!;
  assert.equal(fixed.final_filename, '2026-08-08_12345_village_bike_test_reel_A_003.mov');
  assert.equal(fixed.current_filename, fixed.final_filename);
  assert.equal(fixed.renamed_filename, fixed.final_filename);
  assert.deepEqual(fixed.metadata_raw, { md5Checksum: 'abc', quickTimeCreationDate: camera.quickTimeCreationDate });
  assert.equal(filenameDate(fixed), '2026-08-08');
  assert.equal(cameraCorrection(fixed, camera), null);
});

test('stream camera tag wins over a header and invalid format tag', () => {
  const dates = videoDates({
    format: { tags: { creation_time, [key]: '2026-02-30T00:10:00+0100' } },
    streams: [{ tags: { [key.toUpperCase()]: '2026-05-01T22:33:44.55-07:00' } }],
  });
  assert.equal(dates.captureTime, '2026-05-02T05:33:44.550Z');
  assert.equal(cameraCorrection(file, dates)?.final_filename.slice(0, 10), '2026-05-01');
});

test('header-only files are left untouched by the repair', () => {
  const dates = videoDates({ format: { tags: { creation_time, [key]: 'invalid' } } });
  assert.equal(dates.captureTime, new Date(creation_time).toISOString());
  assert.equal(dates.quickTimeCreationDate, null);
  assert.equal(cameraCorrection(file, dates), null);
  assert.equal(videoDates({}).captureTime, null);
});

test('manual corrections and custom names survive a backfill', () => {
  const manual = { ...file, capture_time: '2026-09-10T00:00:00Z' };
  assert.equal(cameraCorrection(manual, camera), null);
  assert.equal(cameraCorrection({ ...file, final_filename: 'chosen-title.mov' }, camera), null);
  assert.equal(filenameDate({ ...manual, metadata_raw: { quickTimeCreationDate: original } }), '2026-09-10');
});

test('undated files never silently use the upload day and photo offsets are preserved', () => {
  assert.equal(filenameDate({ capture_time: null, metadata_raw: {} }), 'undated');
  assert.equal(filenameDate({ capture_time: camera.captureTime, metadata_raw: {
    imageMediaMetadata: { time: original },
  } }), '2026-08-08');
});
