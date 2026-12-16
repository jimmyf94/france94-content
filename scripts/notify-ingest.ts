/** Native Node so the failure path works even when npm ci failed. */
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

type Notice = { title: string; message: string };
type Counts = {
  ingested: number;
  processed: number;
  geocode_failed?: number;
  asset_stop_reason?: string;
};

const failure: Notice = {
  title: 'France94 · Import failed',
  message: 'The Drive import could not finish. Check the latest run in Studio.',
};

export function importSummary(counts: Counts): Notice | null {
  const { ingested, processed, geocode_failed: warnings = 0, asset_stop_reason: reason } = counts;
  const capped = reason === 'max_passes' || reason === 'max_runtime';
  if (!ingested && !processed && !warnings && !capped && reason !== 'no_progress') return null;
  const message = [`${ingested} new · ${processed} processed.`];
  if (warnings) message.push(`Location lookup failed for ${warnings}.`);
  if (capped) message.push('The next check will resume processing.');
  const needsAttention = warnings || reason === 'no_progress';
  const title = needsAttention ? 'Import needs attention' : capped ? 'Import in progress' : 'Import complete';
  return { title: 'France94 · ' + title, message: message.join(' ') };
}

// Only send aggregate counts and fixed text. Keep credentials, filenames and errors out of logs.
export async function sendPushover(notice: Notice, env = process.env): Promise<'sent' | 'disabled' | 'rejected' | 'unavailable'> {
  const token = env.PUSHOVER_APP_TOKEN?.trim();
  const user = env.PUSHOVER_USER_KEY?.trim();
  if (!token || !user) return 'disabled';
  try {
    const body = new URLSearchParams({ token, user, title: notice.title, message: notice.message });
    if (env.GITHUB_REPOSITORY && env.GITHUB_RUN_ID) {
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

export async function reportImport(counts: Counts | 'failed') {
  const notice = counts === 'failed' ? failure : importSummary(counts);
  if (!notice) return;
  if (process.env.GITHUB_ACTIONS) {
    // A separate step owns both secrets and sends a single notification on failure.
    if (counts !== 'failed' && process.env.GITHUB_OUTPUT) {
      try {
        appendFileSync(process.env.GITHUB_OUTPUT, `notice=${JSON.stringify(notice)}\n`);
      } catch {
        console.warn('Could not write import notification.');
      }
    }
    return;
  }
  await deliver(notice);
}

async function main() {
  const event = process.argv[2];
  const test = event === 'test' || event === 'notification_test';
  const notice = test ? { title: 'France94 Studio', message: 'Import notifications are connected.' }
    : event === 'check_failed' ? { title: 'France94 · Inbox check failed', message: 'Studio could not check the Drive inbox. It will retry in five minutes.' }
    : event === 'failure' ? failure
    : event === 'success' && process.env.IMPORT_NOTICE ? JSON.parse(process.env.IMPORT_NOTICE) as Notice : null;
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
