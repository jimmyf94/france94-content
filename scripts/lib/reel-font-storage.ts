import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { isCustomFont } from './reel-font-catalog.js';
import { validateFontBytes } from './reel-fonts.js';

export const MAX_FONT_BYTES = 3 * 1024 * 1024;
const bucket = 'studio-reel-fonts';
const fontTypes = ['font/ttf', 'font/otf', 'font/woff'];
const unavailable = 'Could not open private font storage. Try again.';
const missing = 'Uploaded font unavailable. Choose a different font or upload it again.';
type Font = { id: string; name: string };

export class CustomFontError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export function fontMimeType(bytes: Buffer) {
  const signature = bytes.toString('ascii', 0, 4);
  return signature === 'wOFF' ? 'font/woff' : signature === 'OTTO' ? 'font/otf' : 'font/ttf';
}

// Reads must not create storage. Never reuse a public bucket for private fonts.
async function privateBucket(db: SupabaseClient, create = false): Promise<boolean> {
  const { data, error } = await db.storage.getBucket(bucket);
  if (data?.public === false) return true;
  const absent = error && (error.status === 404 || Number(error.statusCode) === 404 ||
    error.statusCode === 'NoSuchBucket' || error.message === 'Bucket not found');
  if (!absent) throw new CustomFontError(unavailable, 503);
  if (!create) return false;
  const created = await db.storage.createBucket(bucket, {
    public: false, fileSizeLimit: MAX_FONT_BYTES, allowedMimeTypes: fontTypes,
  });
  if (!created.error) return true;
  // Two editors may race to make the first upload.
  if (await privateBucket(db)) return true;
  throw new CustomFontError(unavailable, 503);
}

function label(filename: string) {
  const base = (filename.split(/[\\/]/).pop() || '').normalize('NFC').replace(/\.(ttf|woff|otf)$/i, '');
  const clean = base.replace(/[^\p{L}\p{M}\p{N} ()-]+/gu, ' ').replace(/\s+/g, ' ').trim();
  return [...clean].slice(0, 80).join('').trim() || 'Uploaded font';
}

// Storage list() does not guarantee user metadata. Keep the display name in
// the same immutable object key, with no user-controlled path characters.
function decode(path: string): Font | null {
  const [id, encoded, extra] = path.split('.');
  if (!id || !isCustomFont(id) || !encoded || !/^[\w-]{1,430}$/.test(encoded) || extra != null) return null;
  const name = Buffer.from(encoded, 'base64url').toString('utf8');
  return name && name === label(name) ? { id, name } : null;
}

async function objects(db: SupabaseClient, search?: string) {
  const files: (Font & { path: string })[] = [];
  if (!await privateBucket(db)) return files;
  const limit = 100;
  for (let offset = 0; ; offset += limit) {
    const { data, error } = await db.storage.from(bucket).list('', {
      limit, offset, search, sortBy: { column: 'name', order: 'asc' },
    });
    if (error) throw new CustomFontError(unavailable, 503);
    for (const file of data) {
      const font = file.id && decode(file.name);
      if (font && (!search || font.id === search)) files.push({ ...font, path: file.name });
    }
    if (data.length < limit) return files;
  }
}

export async function listCustomFonts(db: SupabaseClient): Promise<Font[]> {
  const files = await objects(db);
  return files.map(({ id, name }) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name, 'fr'));
}

export async function storeCustomFont(db: SupabaseClient, filename: string, bytes: Buffer): Promise<Font> {
  if (bytes.length > MAX_FONT_BYTES) throw new CustomFontError('Choose a font up to 3 MiB.', 413);
  if (!bytes.length || !/\.(ttf|otf|woff)$/i.test(filename)) {
    throw new CustomFontError('Choose a TTF, OTF or WOFF font.', 400);
  }
  try { validateFontBytes(bytes); } catch {
    throw new CustomFontError('Could not read the font. Choose a valid TTF, OTF or WOFF file.', 422);
  }
  const id = 'custom-' + randomUUID();
  const name = label(filename);
  const path = id + '.' + Buffer.from(name).toString('base64url');
  await privateBucket(db, true);
  const { error } = await db.storage.from(bucket).upload(path, bytes, {
    contentType: fontMimeType(bytes), upsert: false, cacheControl: '0',
  });
  if (error) throw new CustomFontError('Could not store this font. Try again.', 503);
  return { id, name };
}

export async function loadCustomFont(db: SupabaseClient, id: string): Promise<Buffer> {
  if (!isCustomFont(id)) throw new CustomFontError('Invalid font ID.', 400);
  const [file] = await objects(db, id);
  if (!file) throw new CustomFontError(missing, 404);
  const { data, error } = await db.storage.from(bucket).download(file.path);
  if (error || !data.size || data.size > MAX_FONT_BYTES) throw new CustomFontError(missing, 503);
  return Buffer.from(await data.arrayBuffer());
}
