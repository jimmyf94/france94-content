/** Studio metadata check. No media downloads or SDKs. */
import { loadOAuthClientSecrets } from './lib/google-oauth-secrets.ts';
import { isIngestMedia } from './lib/media-type.ts';

type InboxFile = { id: string; mimeType?: string; name?: string };
type Page = { files?: InboxFile[]; nextPageToken?: string; incompleteSearch?: boolean };
type Settings = {
  auto_ingest_enabled: boolean;
  auto_ingest_interval_minutes: number;
  last_run_status: string | null;
  last_run_started_at: string | null;
  last_run_finished_at: string | null;
  last_run_summary: { asset_stop_reason?: string } | null;
  updated_at: string;
};

function required(key: string) {
  const value = process.env[key]?.trim();
  if (!value) throw new Error('Missing configuration');
  return value;
}

// Never include request URLs, OAuth responses, Drive metadata or raw errors in HTTP responses or logs.
export class ProbeError extends Error {}

async function request(service: string, url: URL | string, init: RequestInit) {
  const response = await fetch(url, { ...init, cache: 'no-store', signal: AbortSignal.timeout(12_000) });
  if (!response.ok) throw new ProbeError(`${service} HTTP ${response.status}`);
  return response;
}

function database(table: string, params: Record<string, string>, patch?: { updated_at: string }) {
  const key = required('SUPABASE_SERVICE_ROLE_KEY');
  const url = new URL('/rest/v1/' + table, required('SUPABASE_URL'));
  url.search = new URLSearchParams(params).toString();
  return request('Supabase', url, {
    headers: { apikey: key, Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    method: patch ? 'PATCH' : 'GET',
    body: patch ? JSON.stringify(patch) : undefined,
  });
}

async function hasNewMedia(): Promise<boolean> {
  const { clientId, clientSecret } = loadOAuthClientSecrets();
  const token = await request('Google OAuth', 'https://oauth2.googleapis.com/token', {
    method: 'POST',
    body: new URLSearchParams({
      client_id: clientId, client_secret: clientSecret,
      refresh_token: required('GOOGLE_REFRESH_TOKEN'), grant_type: 'refresh_token',
    }),
  });
  const { access_token } = await token.json();
  if (!access_token) throw new ProbeError('Google OAuth returned no token');

  const url = new URL('https://www.googleapis.com/drive/v3/files');
  url.search = new URLSearchParams({
    q: `'${required('GOOGLE_DRIVE_FOLDER_ID')}' in parents and trashed = false and mimeType != 'application/vnd.google-apps.folder'`,
    fields: 'nextPageToken,incompleteSearch,files(id,mimeType,name)',
    pageSize: '50', supportsAllDrives: 'true', includeItemsFromAllDrives: 'true',
  }).toString();
  for (;;) {
    const response = await request('Drive', url, { headers: { Authorization: 'Bearer ' + access_token } });
    const page: Page = await response.json();
    if (page.incompleteSearch) throw new ProbeError('Drive search incomplete');
    const ids = (page.files ?? []).filter(isIngestMedia).map(file => file.id);
    // Duplicate uploads may stay in Drive indefinitely. Look up one page of IDs at a time.
    if (ids.length) {
      if (ids.some(id => !id || !/^[\w-]+$/.test(id))) throw new ProbeError('Invalid Drive ID');
      const known = await database('content_assets', {
        select: 'drive_file_id', drive_file_id: 'in.(' + ids.join(',') + ')',
      });
      const rows: { drive_file_id: string }[] = await known.json();
      const registered = new Set(rows.map(row => row.drive_file_id));
      if (ids.some(id => !registered.has(id))) return true;
    }
    if (!page.nextPageToken) return false;
    url.searchParams.set('pageToken', page.nextPageToken);
  }
}

// Match the worker's pending queues and stale claim recovery, even when Drive is empty.
async function hasBacklog(now: number): Promise<boolean> {
  const stale = new Date(now - 120 * 60_000).toISOString();
  const filters = [
    'status.eq.new',
    'and(status.eq.analyzed,analysis_status.eq.complete,final_filename.is.null,processed_at.is.null)',
    'and(status.eq.error,rename_status.eq.success,move_status.eq.failed,final_filename.not.is.null,processed_at.is.null)',
    'and(latitude.not.is.null,longitude.not.is.null,geo_resolved_at.is.null)',
    `and(status.eq.analyzing,updated_at.lt.${stale})`,
    `and(status.eq.renaming,analysis_status.eq.complete,final_filename.is.null,processed_at.is.null,updated_at.lt.${stale})`,
  ];
  const pending = await database('content_assets', { select: 'id', or: '(' + filters.join(',') + ')', limit: '1' });
  return (await pending.json()).length > 0;
}

export async function checkDriveInbox(
  now = Date.now(), dispatchedAt?: string | null,
  stillQueued?: (dispatched: number) => Promise<boolean>,
) {
  const response = await database('pipeline_settings', {
    singleton: 'eq.true',
    select: 'auto_ingest_enabled,auto_ingest_interval_minutes,last_run_status,last_run_started_at,last_run_finished_at,last_run_summary,updated_at',
  });
  const [settings]: Settings[] = await response.json();
  if (!settings) throw new ProbeError('Missing pipeline settings');
  if (!settings.auto_ingest_enabled) return 'disabled';

  const lastActivity = Date.parse(settings.updated_at);
  const busy = settings.last_run_status === 'running' || settings.last_run_status === 'dispatching';
  const recentWorker = busy && now - lastActivity < 45 * 60_000;
  if (recentWorker && settings.last_run_status === 'running') return 'idle';

  // Give Actions time to start. A tracked dispatch must finish before we replace it.
  const dispatched = Date.parse(dispatchedAt ?? '');
  const started = Date.parse(settings.last_run_started_at ?? '');
  if (Number.isFinite(dispatched) && !(started >= dispatched)) {
    if (now - dispatched < 15 * 60_000 || await stillQueued?.(dispatched)) return 'idle';
  }
  // A manual request queued behind a stalled automatic run still needs the
  // watchdog to release that run. Never dispatch another worker over it.
  if (recentWorker) return 'idle';

  const reason = settings.last_run_summary?.asset_stop_reason;
  if (reason === 'max_passes' || reason === 'max_runtime') return 'resume';
  if (await hasNewMedia()) return 'new_media';

  // An idle check must not replace the last real run or postpone its retries.
  const interval = settings.auto_ingest_interval_minutes * 60_000;
  const lastRun = Date.parse(settings.last_run_finished_at ?? '');
  const retryDue = !Number.isFinite(lastRun) || now - lastRun >= interval;
  if (retryDue && await hasBacklog(now)) return 'retry';

  // Keep the overdue indicator alive on quiet days, without writing on every poll.
  if (!busy && now - lastActivity >= 30 * 60_000) {
    await database('pipeline_settings', { singleton: 'eq.true', updated_at: 'eq.' + settings.updated_at },
      { updated_at: new Date(now).toISOString() });
  }
  return 'idle';
}
