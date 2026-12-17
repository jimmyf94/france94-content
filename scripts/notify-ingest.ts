/** Native Node so the failure path works even when npm ci failed. */
import { appendFileSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

type Notice = {
  title: string; message: string; driveUrl?: string; driveLabel?: string; html?: boolean;
  storyId?: string;
  weeklyReelId?: string;
};
type Counts = {
  ingested: number;
  processed: number;
  geocode_failed?: number;
  asset_stop_reason?: string;
};

export type ImportAsset = {
  drive_file_id: string;
  media_type: string;
  status: string;
  file_size: string | number | null;
  duration_seconds?: string | number | null;
  suggested_title?: string | null;
  activity?: string | null;
  content_lane?: string | null;
  geo_locality?: string | null;
  quality_score?: string | number | null;
};

const failure: Notice = {
  title: 'France94 · Import failed',
  message: 'The Drive import could not finish. Check the latest run in Studio.',
};

function displayText(raw: string | null | undefined, limit: number): string {
  const clean = (raw ?? '').replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ').trim();
  if (!clean || /^(unknown|other|null|n\/a)$/i.test(clean)) return '';
  const chars = Array.from(clean);
  const clipped = chars.length > limit ? chars.slice(0, limit - 1).join('') + '…' : clean;
  return clipped.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function sizeLabel(value: number) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const index = Math.min(units.length - 1, Math.max(0, Math.floor(Math.log10(value) / 3)));
  return Number((value / 1000 ** index).toFixed(1)) + ' ' + units[index];
}

function mediaName(type: string) {
  return type === 'image' ? 'photo' : type === 'video' ? 'video' : type === 'audio' ? 'audio file' : 'file';
}

function fileUrl(id: string) {
  return /^[\w-]{1,160}$/.test(id) ? `https://drive.google.com/file/d/${id}/view` : undefined;
}

function assetLines(asset: ImportAsset) {
  const url = fileUrl(asset.drive_file_id);
  const name = displayText(asset.suggested_title, 68) || mediaName(asset.media_type);
  const label = url ? `<a href="${url}">${name}</a>` : name;
  const details = [asset.activity, asset.content_lane].map(value =>
    displayText(value, 16).replace(/^[a-z]/, c => c.toUpperCase()));
  const seconds = Math.round(Number(asset.duration_seconds));
  if (Number.isFinite(seconds) && seconds > 0) {
    details.push(`${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`);
  }
  const bytes = Number(asset.file_size);
  if (Number.isFinite(bytes) && bytes > 0) details.push(sizeLabel(bytes));
  const score = Number(asset.quality_score);
  if (asset.quality_score != null && asset.quality_score !== '' && score >= 0 && score <= 10) {
    details.push(`AI ${Number(score.toFixed(1))}/10`);
  }
  details.push(displayText(asset.geo_locality, 36));
  if (asset.status !== 'processed') details.push(asset.status === 'duplicate' ? 'Duplicate' : 'In inbox');
  return [label, details.filter(Boolean).join(' · ')].filter(Boolean).join('\n');
}

function withAssets(notice: Notice, assets: ImportAsset[], env: NodeJS.ProcessEnv): Notice {
  if (!assets.length) return notice;
  const moved = assets.filter(a => a.status === 'processed');
  const pending = assets.filter(a => a.status !== 'processed');
  const folderId = (moved.length ? env.GOOGLE_DRIVE_PROCESSED_RAW_FOLDER_ID : env.GOOGLE_DRIVE_FOLDER_ID)?.trim();
  const single = assets.length === 1 && fileUrl(assets[0].drive_file_id);
  const driveUrl = single || (folderId && /^[\w-]{1,160}$/.test(folderId)
    ? `https://drive.google.com/drive/folders/${folderId}` : undefined);
  const driveLabel = single ? 'Open in Google Drive' : moved.length ? 'Open Processed in Google Drive' : 'Open Drive inbox';

  const totals = new Map<string, number>();
  for (const asset of assets) {
    const name = mediaName(asset.media_type);
    totals.set(name, (totals.get(name) ?? 0) + 1);
  }
  const kinds = [...totals].map(([name, count]) => `${count} ${name}${count === 1 ? '' : 's'}`);
  if (assets.length > 1 && assets.every(a => Number.isFinite(Number(a.file_size)) && Number(a.file_size) > 0)) {
    kinds.push(sizeLabel(assets.reduce((sum, a) => sum + Number(a.file_size), 0)));
  }
  const types = kinds.join(' · ');
  const header = driveUrl && !single ? `<a href="${driveUrl}">${types}</a>` : types;
  let message = header + '\n' + notice.message;
  let shown = 0;
  // Never split an HTML tag or hide the summary to fit Pushover's 1024-character limit.
  for (const asset of [...moved, ...pending].slice(0, 3)) {
    const next = message + '\n\n' + assetLines(asset);
    if (next.length > 990) break;
    message = next;
    shown++;
  }
  if (assets.length > shown) message += `\n+${assets.length - shown} more`;
  return { ...notice, message, html: true, driveUrl, driveLabel };
}

export function importSummary(counts: Counts | 'failed', assets: ImportAsset[] = [], env = process.env): Notice | null {
  if (counts === 'failed') return withAssets(failure, assets, env);
  const { ingested, processed, geocode_failed: warnings = 0, asset_stop_reason: reason } = counts;
  const capped = reason === 'max_passes' || reason === 'max_runtime';
  if (!ingested && !processed && !warnings && !capped && reason !== 'no_progress') return null;
  const duplicates = assets.filter(a => a.status === 'duplicate').length;
  const message = [`${Math.max(0, ingested - duplicates)} new · ${processed} processed.`];
  if (duplicates) message.push(`${duplicates} duplicate${duplicates > 1 ? 's' : ''} left in the inbox.`);
  if (warnings) message.push(`Location lookup failed for ${warnings}.`);
  if (capped) message.push('The next check will resume processing.');
  const needsAttention = warnings || reason === 'no_progress';
  const title = needsAttention ? 'Import needs attention' : capped ? 'Import in progress' :
    duplicates && !processed ? 'Duplicate upload' : 'Import complete';
  return withAssets({ title: 'France94 · ' + title, message: message.join(' ') }, assets, env);
}

export async function sendPushover(notice: Notice, env = process.env): Promise<'sent' | 'disabled' | 'rejected' | 'unavailable'> {
  const token = env.PUSHOVER_APP_TOKEN?.trim();
  const user = env.PUSHOVER_USER_KEY?.trim();
  if (!token || !user) return 'disabled';
  try {
    const body = new URLSearchParams({ token, user, title: notice.title, message: notice.message });
    if (notice.html) body.set('html', '1');
    if (notice.weeklyReelId) {
      body.set('url', 'https://content.france94.fr/content/weekly-reels/' + encodeURIComponent(notice.weeklyReelId));
      body.set('url_title', 'Review Reel in Studio');
    } else if (notice.storyId) {
      body.set('url', 'https://content.france94.fr/content/stories/' + encodeURIComponent(notice.storyId));
      body.set('url_title', 'Review Story in Studio');
    } else if (notice.driveUrl) {
      // The iOS action targets Drive. HTTPS links in the message also work in a browser.
      body.set('url', 'googledrive://' + notice.driveUrl);
      body.set('url_title', notice.driveLabel || 'Open in Google Drive');
    } else if (env.GITHUB_REPOSITORY && env.GITHUB_RUN_ID) {
      body.set('url', `https://github.com/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`);
      body.set('url_title', 'View import run');
    }
    const response = await fetch('https://api.pushover.net/1/messages.json', {
      method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(5000),
    });
    if (response.status >= 500) return 'unavailable';
    return response.ok && (await response.json()).status === 1 ? 'sent' : 'rejected';
  } catch {
    // Delivery cannot change the import result.
  }
  return 'unavailable';
}

async function deliver(notice: Notice) {
  const result = await sendPushover(notice);
  if (result === 'unavailable') console.warn('Pushover unavailable. Check network connectivity or retry later.');
  if (result === 'rejected') console.warn('Pushover rejected the request. Check the credentials and quota.');
  if (result === 'disabled') console.warn('Pushover disabled. Set PUSHOVER_APP_TOKEN and PUSHOVER_USER_KEY.');
  return result;
}

// Public Actions logs echo step environment variables. Only expose a boolean output.
// The notification itself stays in a private file on the same ephemeral runner.
function noticePath() {
  if (!process.env.RUNNER_TEMP) throw new Error('Missing runner temp directory');
  return join(process.env.RUNNER_TEMP, 'france94-import-notice.json');
}

export function takeRunnerNotice(): Notice | null {
  try {
    const path = noticePath();
    const raw = readFileSync(path, 'utf8');
    unlinkSync(path);
    return JSON.parse(raw) as Notice;
  } catch {
    return null;
  }
}

export async function reportImport(counts: Counts | 'failed', assets: ImportAsset[] = []) {
  try {
    const notice = importSummary(counts, assets);
    if (!notice) return;
    if (process.env.GITHUB_ACTIONS) {
      if (counts === 'failed' && !assets.length) return;
      writeFileSync(noticePath(), JSON.stringify(notice), { mode: 0o600, flag: 'wx' });
      if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, 'notice=true\n');
      return;
    }
    await deliver(notice);
  } catch {
    console.warn('Could not prepare import notification.');
  }
}

async function main() {
  const event = process.argv[2];
  const test = event === 'test' || event === 'notification_test';
  const notice = test ? { title: 'France94 Studio', message: 'Import notifications are connected.' }
    : event === 'check_failed' ? { title: 'France94 · Inbox check failed', message: 'Studio could not check the Drive inbox. It will retry in five minutes.' }
    : event === 'failure' ? takeRunnerNotice() ?? failure
    : event === 'success' ? takeRunnerNotice() : null;
  if (!notice) return;
  const result = await deliver(notice);
  if (result === 'sent') console.log('Pushover accepted the notification.');
  else if (test || event === 'check_failed') process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    console.error('Unable to prepare Pushover notification.');
    process.exitCode = 1;
  });
}
