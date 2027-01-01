import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { test } from 'node:test';
import { createClient } from '@supabase/supabase-js';
import { PREVIEW_BUCKET, PREVIEW_PREFIX, previewObjectPath } from './lib/reel-preview-path.js';
import type { Source } from './lib/reel-preview.js';
import { planPreviews } from './prepare-reel-previews.js';

const now = Date.parse('2027-01-15T12:00:00Z');
function source(mime_type = 'video/mp4'): Source {
  const id = randomUUID();
  return { id, mime_type, drive_file_id: 'test-' + id, checksum: null, file_size: 100,
    duration_seconds: 5, thumbnail_path: 'assets/' + id + '.jpg' };
}
const filename = (row: Source) => basename(previewObjectPath(row)!);

function fixture(recent: Source[], drafts: Source[] = [], stored: string[] = [], isPublic = false) {
  const assets: URLSearchParams[] = [];
  const pages: number[] = [];
  const db = createClient('https://db.invalid', 'test', { global: {
    fetch: async (input, init) => {
      const { pathname, searchParams: query } = new URL(String(input));
      if (pathname === '/storage/v1/bucket/' + PREVIEW_BUCKET) return Response.json({ public: isPublic });
      if (pathname === '/storage/v1/object/list/' + PREVIEW_BUCKET) {
        const { prefix, offset, limit } = JSON.parse(String(init?.body));
        assert.equal(prefix, PREVIEW_PREFIX);
        pages.push(offset);
        return Response.json(stored.slice(offset, offset + limit).map(name => ({ name })));
      }
      if (pathname === '/rest/v1/content_assets') {
        assets.push(query);
        const ids = query.get('id');
        if (ids) return Response.json(drafts.filter(row => ids.includes(row.id)));
        const offset = Number(query.get('offset'));
        return Response.json(recent.slice(offset, offset + Number(query.get('limit'))));
      }
      if (pathname === '/rest/v1/post_candidates') {
        if (!drafts.length) return Response.json([]);
        const clips = drafts.map((row, i) => ({ id:'shot-' + i, assetId:row.id, name:'Shot', kind:'video',
          sourceFrames:150, inFrame:0, outFrame:30, volume:0, overlays:[] }));
        return Response.json([{ reel_instructions: { timeline: { version:1, clips, audio:[] } } }]);
      }
      throw new Error('Unexpected request');
    },
  } });
  return { db, assets, pages };
}

test('newly processed footage is eligible without any Reel, within a seven-day catch-up window', async () => {
  const clip = source('video/quicktime'), audio = source('audio/wav');
  const { db, assets } = fixture([clip, audio]);
  const plan = await planPreviews(db, now);
  assert.equal(plan.timelines.length, 0);
  assert.deepEqual(plan.todo.map(t => t.source.id), [clip.id, audio.id]);
  assert.deepEqual(plan.todo.map(t => t.mime), ['video/mp4', 'audio/mp4']);
  assert.equal(assets.length, 1);
  assert.equal(assets[0].get('processed_at'), 'gte.2027-01-08T12:00:00.000Z');
  assert.equal(assets[0].get('media_type'), 'in.(video,audio)');
  assert.equal(assets[0].get('order'), 'processed_at.desc,id.desc');
});

test('recent and older draft footage use the same eligibility gates and are queued once each', async () => {
  const fresh = source(), old = source();
  const { db, assets } = fixture([fresh], [fresh, old, old]);
  const plan = await planPreviews(db, now);
  assert.equal(plan.timelines.length, 1);
  assert.deepEqual(plan.todo.map(t => t.source.id), [fresh.id, old.id]);
  assert.equal(assets.length, 2);
  assert.equal(assets[1].get('id'), 'in.(' + old.id + ')');
  for (const query of assets) {
    assert.equal(query.get('status'), 'eq.processed');
    assert.equal(query.get('drive_file_id'), 'not.is.null');
    assert.deepEqual(query.getAll('or'), [
      '(hard_locked.is.null,hard_locked.eq.false)',
      '(candidate_eligibility.is.null,candidate_eligibility.in.(eligible,manual_only))',
      '(usage_status.is.null,usage_status.not.in.(archived,hard_locked))',
    ]);
  }
});

test('paginate footage and storage before planning work, skipping every existing preview', async () => {
  const cached = Array.from({ length: 200 }, () => source());
  const fresh = source();
  const { db, assets, pages } = fixture([...cached, fresh], [], cached.map(filename));
  const plan = await planPreviews(db, now);
  assert.deepEqual(assets.map(q => q.get('offset')), ['0', '200']);
  assert.deepEqual(pages, [0, 100, 200]);
  assert.deepEqual(plan.todo.map(t => t.source.id), [fresh.id]);
  assert.equal(plan.paths[cached[199].id], previewObjectPath(cached[199]));
});

test('public storage stops catch-up before any asset lookup', async () => {
  const { db, assets, pages } = fixture([source()], [], [], true);
  await assert.rejects(planPreviews(db, now), /private bucket/i);
  assert.equal(assets.length + pages.length, 0);
});
