import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, randomUUID } from 'node:crypto';
import { google } from 'googleapis';
import { z } from 'zod';
import { loadOAuthClientSecrets, OAUTH_REDIRECT_URI } from './oauth-secrets';
import { getSupabaseServiceRole } from './supabase-server';
import { asTimelineAsset, TIMELINE_ASSET_COLUMNS, TimelineError } from './timeline-assets';
import {
  reelImportFormat, REEL_IMPORT_CHUNK, REEL_IMPORT_MAX_BYTES, REEL_IMPORT_MAX_FRAMES,
  type ImportMetadata, type ImportProgress,
} from './reel-import-formats';

const metadata = z.object({
  name: z.string().trim().min(1).max(255).regex(/^[^/\\\p{Cc}\p{Cf}]+$/u),
  size: z.number().int().min(1).max(REEL_IMPORT_MAX_BYTES),
  frames: z.number().int().min(1).max(REEL_IMPORT_MAX_FRAMES).nullable(),
}).strict();

type Session = ImportMetadata & {
  assetId: string; folder: string; location: string; offset: number; expires: number;
};

const driveOrigin = 'https://www.googleapis.com';
const uploadPath = '/upload/drive/v3/files';
const driveFields = 'id,webViewLink,md5Checksum,mimeType,size,parents,appProperties';
const invalid = () => new TimelineError('Import session invalid or expired. Drop the file again.', 409);
const unavailable = () => new TimelineError('Drive import interrupted. Please try again.', 502);

function key() {
  const secret = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!secret) throw new TimelineError('Media storage is unavailable.', 503);
  return Buffer.from(hkdfSync('sha256', secret, '', 'france94/studio/reel-import/v1', 32));
}

// A resumable Drive URL is a bearer capability. Only the server sees it.
// Authenticated encryption also binds the byte offset, folder, actor and type.
function progress(s: Session, actor: string): ImportProgress {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(), iv);
  cipher.setAAD(Buffer.from(actor));
  const data = Buffer.concat([iv, cipher.update(JSON.stringify(s)), cipher.final(), cipher.getAuthTag()]);
  return { ticket: data.toString('base64url'), offset: s.offset };
}

function openSession(ticket: string, actor: string): Session {
  if (!/^[\w-]{64,6144}$/.test(ticket)) throw invalid();
  const data = Buffer.from(ticket, 'base64url');
  if (data.toString('base64url') !== ticket) throw invalid();
  try {
    const cipher = createDecipheriv('aes-256-gcm', key(), data.subarray(0, 12));
    cipher.setAAD(Buffer.from(actor));
    cipher.setAuthTag(data.subarray(-16));
    const s: Session = JSON.parse(Buffer.concat([cipher.update(data.subarray(12, -16)), cipher.final()]).toString());
    if (s.expires <= Date.now() || s.folder !== process.env.GOOGLE_DRIVE_PROCESSED_RAW_FOLDER_ID?.trim()) throw invalid();
    return s;
  } catch { throw invalid(); }
}

async function token() {
  const { clientId, clientSecret } = loadOAuthClientSecrets();
  const auth = new google.auth.OAuth2(clientId, clientSecret, OAUTH_REDIRECT_URI);
  auth.setCredentials({ refresh_token: process.env.GOOGLE_REFRESH_TOKEN?.trim() });
  const result = await auth.getAccessToken();
  if (!result.token) throw unavailable();
  return result.token;
}

export async function beginImport(actor: string, body: unknown) {
  const parsed = metadata.safeParse(body);
  if (!parsed.success) throw new TimelineError('Check the filename, duration and file size (maximum 300 MiB).', 422);
  const file = parsed.data;
  let format;
  try { format = reelImportFormat(file.name); } catch { throw new TimelineError('Unsupported file format.', 422); }
  if ((file.frames === null) !== (format.kind === 'image')) throw new TimelineError('Invalid media duration.', 422);
  const folder = process.env.GOOGLE_DRIVE_PROCESSED_RAW_FOLDER_ID?.trim();
  if (!folder) throw new TimelineError('The processed media folder is not configured.', 503);
  const assetId = randomUUID();
  const query = new URLSearchParams({ uploadType: 'resumable', supportsAllDrives: 'true', fields: driveFields });
  const res = await fetch(driveOrigin + uploadPath + '?' + query, {
    method: 'POST', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(20000),
    headers: {
      Authorization: 'Bearer ' + await token(), 'Content-Type': 'application/json',
      'X-Upload-Content-Type': format.mimeType, 'X-Upload-Content-Length': String(file.size),
    },
    body: JSON.stringify({ name: file.name, parents: [folder], mimeType: format.mimeType,
      appProperties: { studioImport: assetId } }),
  });
  const location = res.headers.get('location');
  if (!res.ok || !location || location.length > 2048) throw unavailable();
  const target = new URL(location);
  if (target.origin !== driveOrigin || target.pathname !== uploadPath || !target.searchParams.get('upload_id')) {
    throw unavailable();
  }
  return progress({ ...file, assetId, folder, location, offset: 0, expires: Date.now() + 60 * 60 * 1000 }, actor);
}

// Never trust browser MIME declarations. Check the first actual bytes before
// sending anything to Drive, including distinguishing AVIF from MPEG-4.
export function validMediaHeader(bytes: Buffer, ext: string) {
  const has = (at: number, tag: string) => bytes.toString('latin1', at, at + tag.length) === tag;
  if (bytes.length < 12) return false;
  switch (ext) {
    case 'png': return has(0, '\x89PNG\r\n\x1a\n') && has(12, 'IHDR');
    case 'jpg': case 'jpeg': return has(0, '\xff\xd8\xff');
    case 'webp': return has(0, 'RIFF') && has(8, 'WEBP') && has(12, 'VP8');
    case 'wav': return has(0, 'RIFF') && has(8, 'WAVE');
    case 'webm': return has(0, '\x1a\x45\xdf\xa3') && bytes.subarray(4, 512).includes('webm');
    case 'mp3': return has(0, 'ID3') || (bytes[0] === 255 && (bytes[1] & 0xe6) === 0xe2);
    case 'mov': case 'mp4': case 'm4a': case 'avif': {
      if (!has(4, 'ftyp')) return ext === 'mov' && (has(4, 'moov') || has(4, 'mdat') || has(4, 'wide'));
      const end = bytes.readUInt32BE();
      if (end < 16 || end > bytes.length || end > 4096) return false;
      const brands = [bytes.toString('latin1', 8, 12)];
      for (let i = 16; i + 4 <= end; i += 4) brands.push(bytes.toString('latin1', i, i + 4));
      if (brands.includes('avif') || brands.includes('avis')) return ext === 'avif';
      if (ext === 'avif') return false;
      if (brands[0] === 'M4A ') return ext === 'm4a';
      return brands.some(b => /^(?:isom|iso[2-9]|mp4[12]|M4V |qt  |avc1|dash|MSNV|3gp.)$/.test(b));
    }
    default: return false;
  }
}

const completed = z.object({
  id: z.string().regex(/^[\w-]+$/), size: z.string(), mimeType: z.string(),
  parents: z.array(z.string()), appProperties: z.object({ studioImport: z.string() }),
  webViewLink: z.string().optional(), md5Checksum: z.string().optional(),
});

async function register(s: Session, response: Response) {
  const { kind, mimeType, ext } = reelImportFormat(s.name);
  const result = await response.json().catch(() => null);
  let file = completed.safeParse(result);
  // Some resumable sessions return only the default Drive fields. Verify
  // private metadata with the creating account before registering any ID.
  if (!file.success && typeof result?.id === 'string' && /^[\w-]+$/.test(result.id)) {
    const query = new URLSearchParams({ supportsAllDrives:'true', fields:driveFields });
    const read = await fetch(driveOrigin + '/drive/v3/files/' + result.id + '?' + query, {
      headers: { Authorization:'Bearer ' + await token() }, cache:'no-store',
      signal:AbortSignal.timeout(15000), redirect:'error',
    });
    if (!read.ok) throw unavailable();
    file = completed.safeParse(await read.json());
    if (file.success && file.data.id !== result.id) throw unavailable();
  }
  if (!file.success || file.data.appProperties.studioImport !== s.assetId ||
    !file.data.parents.includes(s.folder) || file.data.mimeType !== mimeType || Number(file.data.size) !== s.size) {
    throw unavailable();
  }
  const stored = file.data;
  const db = getSupabaseServiceRole();
  const { data, error } = await db.from('content_assets').insert({
    id: s.assetId, drive_file_id: stored.id, drive_parent_folder_id: s.folder, processed_drive_folder_id: s.folder,
    drive_web_view_link: stored.webViewLink, checksum: stored.md5Checksum, original_filename: s.name,
    current_filename: s.name, final_filename: s.name, source: 'google_drive', status: 'processed',
    candidate_eligibility: 'manual_only', processed_at: new Date().toISOString(), analysis_status: 'complete',
    media_type: kind, mime_type: mimeType, file_extension: ext, file_size: s.size,
    duration_seconds: s.frames === null ? null : s.frames / 30,
    visual_summary: 'Studio import', metadata_raw: { source: 'reel_import' },
  }).select(TIMELINE_ASSET_COLUMNS).single();

  // A retry after a lost final response must return the original asset even
  // if another instance already registered the same completed session.
  let row = data;
  if (error || !row) {
    const lookup = await db.from('content_assets').select(TIMELINE_ASSET_COLUMNS)
      .eq('id', s.assetId).eq('drive_file_id', stored.id).maybeSingle();
    if (lookup.error) throw unavailable();
    row = lookup.data;
  }
  if (!row) {
    // Limit cleanup to this ticket's just-created file on a definite rejection.
    if (error && /^(22|23)/.test(error.code)) {
      await fetch(driveOrigin + '/drive/v3/files/' + stored.id + '?supportsAllDrives=true', {
        method: 'PATCH', redirect: 'error', signal: AbortSignal.timeout(10000),
        headers: { Authorization: 'Bearer ' + await token(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ trashed: true }),
      }).catch(() => null);
      throw new TimelineError('Could not register this file. Check for an existing copy in the library.', 422);
    }
    throw unavailable();
  }
  const item = asTimelineAsset(row as unknown as Record<string, unknown>);
  if (!item) throw new TimelineError('This media is unavailable in Studio.', 422);
  // Keep the Drive reference on the server. A resumed final response can
  // resolve to an already registered asset, which must not create another job.
  return { item, previewSource: data && !error ? {
    id:s.assetId,drive_file_id:stored.id,checksum:stored.md5Checksum??null,
    mime_type:mimeType,duration_seconds:s.frames===null?null:s.frames/30,
    file_size:s.size,thumbnail_path:null,hard_locked:false,usage_status:null,
    candidate_eligibility:'manual_only',
  } : null };
}

export async function continueImport(actor: string, ticket: string, range: string, bytes: Buffer) {
  const s = openSession(ticket, actor);
  const probe = range === 'bytes */' + s.size && !bytes.length;
  const { ext, mimeType } = reelImportFormat(s.name);
  const end = Math.min(s.size, s.offset + REEL_IMPORT_CHUNK);
  if (!probe) {
    if (range !== 'bytes ' + s.offset + '-' + (end - 1) + '/' + s.size || bytes.length !== end - s.offset) {
      throw new TimelineError('Unexpected import chunk. Restart this import.', 409);
    }
    if (s.offset === 0 && !validMediaHeader(bytes, ext)) {
      throw new TimelineError('The file contents do not match its extension.', 422);
    }
  }
  // The Drive upload session itself authorizes this PUT. No Google account
  // credential travels with the chunks or reaches a browser. 308 is progress.
  const response = await fetch(s.location, {
    method: 'PUT', redirect: 'manual', cache: 'no-store', signal: AbortSignal.timeout(42000),
    headers: { 'Content-Range': range, 'Content-Type': mimeType, 'Content-Length': String(bytes.length) },
    body: new Uint8Array(bytes),
  });
  if (response.status === 200 || response.status === 201) return register(s, response);
  if (response.status === 404 || response.status === 410) throw invalid();
  if (response.status !== 308) throw unavailable();
  const ack = response.headers.get('range');
  const match = ack?.match(/^bytes=0-(\d+)$/i);
  if (ack && !match) throw unavailable();
  const offset = match ? Number(match[1]) + 1 : 0;
  if (!Number.isSafeInteger(offset) || offset < s.offset || offset >= s.size || (!probe && offset > end)) throw unavailable();
  return progress({ ...s, offset }, actor);
}
