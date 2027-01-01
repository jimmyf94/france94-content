import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { SupabaseClient } from '@supabase/supabase-js';
import { PREVIEW_BUCKET, PREVIEW_PREFIX } from './reel-preview-path.js';
import { encodePoster, encodePreview, missingPreviews, type Source } from './reel-preview.js';
import { withTempDir } from './video-preprocess.js';

type IngestSource = Source & {
  candidate_eligibility: string | null;
  usage_status: string | null;
  hard_locked: boolean | null;
};

// Use the original bytes already fetched for analysis. The draft worker and
// Studio resolve this same immutable key, even after Drive renames the file.
export async function ingestReelPreview(
  db: SupabaseClient, source: IngestSource, bytes: Buffer, deadline = Infinity, encodeTimeoutMs?:number,
) {
  try {
    // Let the catch-up worker handle the end of long runs, leaving time
    // for the original asset's analysis, rename and move to finish.
    if (deadline - Date.now() < 120_000) return 'deferred';
    if (source.hard_locked || ['archived', 'hard_locked'].includes(source.usage_status ?? '') ||
        !['eligible', 'manual_only'].includes(source.candidate_eligibility ?? 'eligible')) return 'skipped';
    if (!bytes.length || (source.file_size != null && bytes.length !== source.file_size)) return 'skipped';
    const asset = { ...source, file_size: bytes.length };
    const plan = (existing: Set<string>) => missingPreviews([asset.id], [asset], existing)[0];
    const target = plan(new Set());
    if (!target) return 'skipped';
    const checksum = asset.checksum?.trim().toLowerCase();
    if (checksum && createHash('md5').update(bytes).digest('hex') !== checksum) return 'skipped';

    const bucket = await db.storage.getBucket(PREVIEW_BUCKET);
    if (bucket.error || bucket.data?.public !== false) return 'unavailable';
    const store = db.storage.from(PREVIEW_BUCKET);
    const existing = await store.list(PREVIEW_PREFIX, { search: basename(target.path), limit: 3 });
    if (existing.error || !existing.data) return 'unavailable';
    const todo = plan(new Set(existing.data.map(item => item.name)));
    if (!todo) return 'cached';

    async function put(path: string, buffer: Buffer, contentType: string) {
      const { error } = await store.upload(path, buffer, { contentType, cacheControl: '86400', upsert: false });
      // Another worker may have finished the same immutable object meanwhile.
      if (error && error.status !== 409 && Number(error.statusCode) !== 409) throw error;
    }

    return await withTempDir('fr94-ingest-preview-', async dir => {
      const input = join(dir, 'source');
      await writeFile(input, bytes, { flag: 'wx' });
      const output = todo.posterOnly ? input : await encodePreview(input, dir, todo.mime, encodeTimeoutMs);
      if (!output) return 'skipped';
      if (!todo.posterOnly) await put(todo.path, await readFile(output), todo.mime);
      // Successful Drive thumbnails are already used directly by Studio.
      if (todo.poster) await put(todo.path + '.jpg', await encodePoster(output), 'image/jpeg');
      return 'ready';
    });
  } catch {
    // Missing previews can be retried later. Don't expose private media URLs
    // from provider errors or turn a successful analysis into a failed import.
    return 'unavailable';
  }
}
