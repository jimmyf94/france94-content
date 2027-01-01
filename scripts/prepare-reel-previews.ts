import 'dotenv/config';
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { drive_v3 } from 'googleapis';
import { getDriveClient } from './lib/google-drive-auth.js';
import { BASE_PREVIEW_PREFIX, PREVIEW_BUCKET, PREVIEW_PREFIX, basePreviewPath, previewObjectPath } from './lib/reel-preview-path.js';
import { MAX_SOURCE_BYTES, draftTimelines, encodeBasePreview, encodePoster, encodePreview, missingPreviews, type Source } from './lib/reel-preview.js';
import { timelineAssetIds } from './lib/reel-timeline.js';

async function filenames(db: SupabaseClient, prefix: string) {
  const existing = new Set<string>();
  const store = db.storage.from(PREVIEW_BUCKET);
  for (let offset = 0; ; offset += 100) {
    const { data, error } = await store.list(prefix,
      { offset, limit: 100, sortBy: { column: 'name', order: 'asc' } });
    if (error || !data) throw new Error('Could not check existing previews');
    for (const item of data) existing.add(item.name);
    if (data.length < 100) return existing;
  }
}

// A scan, rather than a list of IDs on the public workflow, also catches
// interrupted uploads and merged workflow dispatches. Keep the lookback
// bounded so a deployment does not transcode the entire historic library.
export async function planPreviews(db: SupabaseClient, now=Date.now()) {
  const bucket = await db.storage.getBucket(PREVIEW_BUCKET);
  if (bucket.error || bucket.data?.public !== false) throw new Error('A private bucket is required');
  const eligible = () => db.from('content_assets')
    .select('id,mime_type,checksum,drive_file_id,file_size,duration_seconds,thumbnail_path')
    .eq('status','processed').not('drive_file_id','is',null)
    .or('hard_locked.is.null,hard_locked.eq.false')
    .or('candidate_eligibility.is.null,candidate_eligibility.in.(eligible,manual_only)')
    .or('usage_status.is.null,usage_status.not.in.(archived,hard_locked)');
  const recent:Source[]=[];
  const since=new Date(now-7*86400_000).toISOString();
  for(let offset=0; ;offset+=200){
    const result=await eligible().in('media_type',['video','audio']).gte('processed_at',since)
      .order('processed_at',{ascending:false}).order('id',{ascending:false}).range(offset,offset+199);
    if(result.error)throw result.error;
    recent.push(...result.data);
    if(result.data.length<200)break;
  }
  const drafts = await db.from('post_candidates').select('reel_instructions')
    .eq('post_type', 'reel').in('status', ['needs_review','needs_rewrite'])
    .not('reel_instructions->timeline', 'is', null)
    .order('updated_at', { ascending: false }).limit(32);
  if (drafts.error) throw drafts.error;
  const timelines = draftTimelines(drafts.data ?? []);
  const seen=new Set(recent.map(asset=>asset.id));
  const ids = [...new Set(timelines.flatMap(timelineAssetIds))].filter(id=>!seen.has(id));
  const assets: Source[] = [...recent];
  for (let i = 0; i < ids.length; i += 60) {
    const result = await eligible().in('id', ids.slice(i, i + 60));
    if (result.error) throw result.error;
    assets.push(...result.data);
  }
  const existing = await filenames(db, PREVIEW_PREFIX);
  const paths: Record<string, string> = {};
  for (const asset of assets) {
    const path = previewObjectPath(asset);
    if (path) paths[asset.id] = path;
  }
  return { todo: missingPreviews([...seen,...ids], assets, existing), timelines, paths, existing };
}

async function buildBases(db: SupabaseClient, plan: Awaited<ReturnType<typeof planPreviews>>, deadline: number) {
  const store = db.storage.from(PREVIEW_BUCKET);
  const built = await filenames(db, BASE_PREVIEW_PREFIX);
  const { timelines, paths, existing } = plan;
  let uploaded = 0, failed = 0;
  for (const timeline of timelines) {
    if (uploaded + failed >= 5 || Date.now() >= deadline) break;
    const path = basePreviewPath(timeline, paths);
    if (!path) continue;
    const name = path.slice(BASE_PREVIEW_PREFIX.length + 1);
    const ids = [...new Set(timeline.clips.map(c => c.assetId))];
    if (built.has(name) || !ids.every(id => existing.has(paths[id].slice(PREVIEW_PREFIX.length + 1)))) continue;
    const dir = await mkdtemp(join(tmpdir(), 'reel-base-'));
    try {
      const inputs = new Map<string, string>();
      let bytes = 0;
      for (const id of ids) {
        if (Date.now() >= deadline) break;
        const { data, error } = await store.download(paths[id]);
        if (error || !data) throw new Error('Missing input');
        bytes += data.size;
        if (bytes > MAX_SOURCE_BYTES) throw new Error('Base inputs too large');
        const file = join(dir, String(inputs.size) + '.mp4');
        await writeFile(file, new Uint8Array(await data.arrayBuffer()));
        inputs.set(id, file);
      }
      if (Date.now() >= deadline) break;
      const file = await encodeBasePreview(timeline, inputs, dir);
      const { error } = await store.upload(path, await readFile(file),
        { contentType: 'video/mp4', cacheControl: '86400', upsert: false });
      if (error) throw error;
      built.add(name);
      uploaded++;
    } catch { failed++; }
    finally { await rm(dir, { recursive: true, force: true }); }
  }
  console.log('Continuous previews completed.', { uploaded, failed });
  if (failed) process.exitCode = 1;
}

// Keep only one file in progress and enforce the cap even if the Drive row
// has no size, or the backing object has changed since ingestion.
async function download(drive: drive_v3.Drive, source: Source, input: string) {
  const signal = AbortSignal.timeout(90_000);
  const response = await drive.files.get(
    { fileId: source.drive_file_id, alt: 'media', supportsAllDrives: true },
    { responseType: 'stream', signal },
  );
  const md5 = createHash('md5');
  let size = 0;
  await pipeline(response.data, async function* (stream) {
    for await (const chunk of stream) {
      size += chunk.length;
      if (size > MAX_SOURCE_BYTES) throw new Error('Oversize source');
      md5.update(chunk);
      yield chunk;
    }
  }, createWriteStream(input, { flags: 'wx' }), { signal });
  if (!size || (source.checksum && /^[0-9a-f]{32}$/i.test(source.checksum) &&
      source.checksum.toLowerCase() !== md5.digest('hex'))) throw new Error('Source changed');
}

async function main() {
  const db = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { autoRefreshToken: false, persistSession: false } });
  const plan = await planPreviews(db);
  const { todo } = plan;
  const drive = todo.some(t => !t.posterOnly) ? await getDriveClient() : null;
  const store = db.storage.from(PREVIEW_BUCKET);
  const deadline = Date.now() + 22 * 60_000;
  let uploaded = 0, posters = 0, posterFailures = 0, skipped = 0, failed = 0, attempted = 0;
  for (const { source, path, mime, poster, posterOnly } of todo) {
    if (Date.now() > deadline) break;
    attempted++;
    const dir = await mkdtemp(join(tmpdir(), 'reel-preview-'));
    try {
      let output = join(dir, 'preview');
      if (!posterOnly) {
        const input = join(dir, 'source');
        await download(drive!, source, input);
        const preview = await encodePreview(input, dir, mime);
        if (!preview) { skipped++; continue; }
        output = preview;
        const { error } = await store.upload(path, await readFile(output),
          { contentType: mime, cacheControl: '86400', upsert: false });
        if (error && error.status!==409 && Number(error.statusCode)!==409) throw error;
        plan.existing.add(path.slice(PREVIEW_PREFIX.length + 1));
        uploaded++;
      }
      if (poster) {
        try {
          if (posterOnly) {
            const { data, error } = await store.download(path);
            if (error || !data) throw new Error('Missing preview');
            await writeFile(output, new Uint8Array(await data.arrayBuffer()));
          }
          const { error } = await store.upload(path + '.jpg', await encodePoster(output),
            { contentType: 'image/jpeg', cacheControl: '86400', upsert: false });
          if (error && error.status!==409 && Number(error.statusCode)!==409) throw error;
          posters++;
        } catch { posterFailures++; } // A missing poster must not block a playable preview.
      }
    } catch {
      // Drive and Storage error payloads may include private URLs and IDs.
      failed++;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  console.log('Private previews completed.', { uploaded, posters, posterFailures, skipped, failed, remaining: todo.length - attempted });
  if (failed) process.exitCode = 1;
  await buildBases(db, plan, deadline + 2 * 60_000);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    console.error('Preview preparation unavailable. Check the private bucket and service configuration.');
    process.exitCode = 1;
  });
}
