import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { parsePresetDraft, type PresetDraft, type ReelPreset } from '@fr94/reel-presets';
import { checkTimelineSources, TimelineError } from './timeline-assets';

export const MAX_PRESET_BYTES = 256 * 1024;
const bucket = 'studio-reel-presets';
const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const unavailable = () => new TimelineError('Could not open private preset storage. Try again.', 503);

// Reads and deletions never provision storage. A simultaneous first save can
// win creation, so verify its permissions before writing anything.
async function privateBucket(db: SupabaseClient, create = false): Promise<boolean> {
  const { data, error } = await db.storage.getBucket(bucket);
  if (data?.public === false) return true;
  const absent = error && (error.status === 404 || Number(error.statusCode) === 404 ||
    error.statusCode === 'NoSuchBucket' || error.message === 'Bucket not found');
  if (!absent) throw unavailable();
  if (!create) return false;
  const created = await db.storage.createBucket(bucket, {
    public: false, allowedMimeTypes: ['application/json'], fileSizeLimit: MAX_PRESET_BYTES,
  });
  if (!created.error || await privateBucket(db)) return true;
  throw unavailable();
}

// Each save writes a new object, never a shared index. List live IDs on every
// request so another editor's additions and deletions are visible immediately.
const cache = new Map<string, { version: string; preset: ReelPreset }>();

async function readPreset(db: SupabaseClient, id: string, version: string): Promise<ReelPreset | null> {
  const cached = cache.get(id);
  if (cached?.version === version) return cached.preset;
  const { data, error } = await db.storage.from(bucket).download(id + '.json');
  if (error) {
    // A concurrent delete can land between list and download.
    if (error.status === 404 || Number(error.statusCode) === 404 || error.statusCode === 'NoSuchKey') return null;
    throw unavailable();
  }
  if (!data.size || data.size > MAX_PRESET_BYTES) return null;
  const text = await data.text();
  try {
    const { id: storedId, createdAt, ...draft } = JSON.parse(text);
    if (storedId !== id || typeof createdAt !== 'string' || new Date(createdAt).toISOString() !== createdAt) return null;
    const preset = { ...parsePresetDraft(draft), id, createdAt };
    if (cache.size >= 128) cache.delete(cache.keys().next().value!);
    cache.set(id, { version, preset });
    return preset;
  } catch {
    // A malformed or incompatible file must not disable the rest of the library.
    return null;
  }
}

export async function listReelPresets(db: SupabaseClient): Promise<ReelPreset[]> {
  if (!await privateBucket(db)) return [];
  const presets = new Map<string, ReelPreset>();
  const limit = 100;
  for (let offset = 0; ; offset += limit) {
    const { data, error } = await db.storage.from(bucket).list('', {
      offset, limit, sortBy: { column: 'name', order: 'asc' },
    });
    if (error) throw unavailable();
    for (let i = 0; i < data.length; i += 8) {
      await Promise.all(data.slice(i, i + 8).map(async file => {
        if (!file.id || !file.name.endsWith('.json')) return;
        const id = file.name.slice(0, -5);
        if (!idPattern.test(id)) return;
        const preset = await readPreset(db, id, file.id + ':' + file.updated_at);
        if (preset) presets.set(id, preset);
      }));
    }
    if (data.length < limit) break;
  }
  return [...presets.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function storeReelPreset(db: SupabaseClient, input: unknown): Promise<ReelPreset> {
  let draft: PresetDraft;
  try { draft = parsePresetDraft(input); }
  catch (error) {
    throw new TimelineError(error instanceof Error ? error.message : 'Invalid preset.', 422);
  }
  const preset = { ...draft, id: randomUUID(), createdAt: new Date().toISOString() };
  const bytes = Buffer.from(JSON.stringify(preset));
  if (bytes.length > MAX_PRESET_BYTES) throw new TimelineError('This preset is too large.', 413);
  await checkTimelineSources(db, { version: 1, clips: [], audio: [], layers: draft.layers });
  await privateBucket(db, true);
  const { error } = await db.storage.from(bucket).upload(preset.id + '.json', bytes, {
    contentType: 'application/json', upsert: false, cacheControl: '0',
  });
  if (error) throw unavailable();
  return preset;
}

export async function deleteReelPreset(db: SupabaseClient, id: string | null) {
  if (!id || !idPattern.test(id)) throw new TimelineError('Invalid preset ID.');
  if (!await privateBucket(db)) return;
  const { error } = await db.storage.from(bucket).remove([id + '.json']);
  if (error) throw unavailable();
  cache.delete(id);
}
