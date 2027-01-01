import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { MAX_SOURCE_SECONDS } from '@fr94/reel-preview-path';
import { prepareImportPreview } from './import-preview';

type Source = Parameters<typeof prepareImportPreview>[0];
type Services = NonNullable<Parameters<typeof prepareImportPreview>[2]>;
const original = Buffer.from('complete video');
const source: Source = {
  id: randomUUID(), drive_file_id: 'verified-file', checksum: null,
  mime_type: 'video/mp4', duration_seconds: 45, file_size: original.length,
  thumbnail_path: null, hard_locked: false, usage_status: null, candidate_eligibility: 'manual_only',
};

function fixture(result: Awaited<ReturnType<Services['prepare']>> = 'ready') {
  const reads: string[] = [];
  const encodes: [Source, Buffer][] = [];
  let repairs = 0;
  const services: Services = {
    async readOriginal(id) { reads.push(id); return original; },
    async prepare(asset, bytes) { encodes.push([asset,bytes]); return result; },
    async repair() { repairs++; },
  };
  return { services, reads, encodes, get repairs() { return repairs; } };
}

test('one-chunk imports reuse the upload bytes and never queue a second build on success', async () => {
  for (const status of ['ready','cached'] as const) {
    const f = fixture(status);
    const bytes = Buffer.from(original);
    await prepareImportPreview(source, bytes, f.services);
    assert.deepEqual(f.reads, []);
    assert.equal(f.encodes.length, 1);
    assert.equal(f.encodes[0][0], source);
    assert.equal(f.encodes[0][1], bytes);
    assert.equal(f.repairs, 0);
  }
});

test('a trailing chunk or final offset probe fetches the complete verified Drive file once', async () => {
  for (const tail of [original.subarray(-3), Buffer.alloc(0)]) {
    const f = fixture();
    const asset = { ...source, mime_type: 'video/webm' };
    await prepareImportPreview(asset, tail, f.services);
    assert.deepEqual(f.reads, [asset.drive_file_id]);
    assert.deepEqual(f.encodes, [[asset,original]]);
    assert.equal(f.repairs, 0);
  }
});

test('oversize or long uploads use the background worker without another local download', async () => {
  for (const change of [{ file_size: 48*1024*1024+1 }, { duration_seconds: 91 }, { duration_seconds: MAX_SOURCE_SECONDS }]) {
    const f = fixture();
    await prepareImportPreview({ ...source,...change }, Buffer.alloc(0), f.services);
    assert.deepEqual(f.reads, []);
    assert.deepEqual(f.encodes, []);
    assert.equal(f.repairs, 1);
  }
});

test('a transient Drive, encoder or storage failure triggers a single repair', async () => {
  for (const failure of ['readOriginal','prepare','unavailable'] as const) {
    const f = fixture('unavailable');
    if (failure === 'readOriginal') f.services.readOriginal = async id => { f.reads.push(id); throw new Error('timeout'); };
    if (failure === 'prepare') f.services.prepare = async () => { throw new Error('timeout'); };
    await prepareImportPreview(source, Buffer.alloc(0), f.services);
    assert.deepEqual(f.reads, [source.drive_file_id]);
    assert.equal(f.repairs, 1);
  }
});

test('unsupported sources and missing or out-of-range durations do not trigger work', async () => {
  const f = fixture();
  for (const change of [{ mime_type: 'image/png' }, { mime_type: 'audio/mpeg' }, { file_size: null },
    { duration_seconds: null }, { duration_seconds: MAX_SOURCE_SECONDS+1 }, { drive_file_id: '' }]) {
    await prepareImportPreview({ ...source,...change }, original, f.services);
  }
  assert.deepEqual(f.reads, []);
  assert.deepEqual(f.encodes, []);
  assert.equal(f.repairs, 0);
});
