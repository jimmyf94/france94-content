import { createHash } from 'node:crypto';

import { checkDriveInbox, ProbeError } from '../../../../../scripts/check-drive-inbox';
import { dispatchGithubWorkflow } from '../../../../lib/github-dispatch';
import { getSupabaseServiceRole } from '../../../../lib/supabase-server';

export const runtime = 'nodejs';
export const maxDuration = 50;

const unauthorized = () => Response.json({ error: 'Unauthorized' }, { status: 401 });
const failed = (error: string) => Response.json({ error }, { status: 502 });

export async function POST(request: Request) {
  const ticket = request.headers.get('x-inbox-ticket') ?? '';
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(ticket)) return unauthorized();

  const now = Date.now();
  const db = getSupabaseServiceRole();
  // UPDATE ... RETURNING consumes the ticket atomically, including concurrent deliveries.
  const { data: poll, error } = await db.from('drive_inbox_poll')
    .update({ ticket_hash: null })
    .eq('singleton', true)
    .eq('ticket_hash', createHash('sha256').update(ticket).digest('hex'))
    .gte('issued_at', new Date(now - 90_000).toISOString())
    .select('request_id, dispatched_at, alerted_at').maybeSingle();
  if (error) return failed('Ticket verification failed');
  if (!poll) return unauthorized();

  const record = (key: 'dispatched_at' | 'alerted_at') => db.from('drive_inbox_poll')
    .update({ [key]: new Date(now).toISOString() }).eq('request_id', poll.request_id);
  const dispatch = (inputs: Record<string, string>) =>
    dispatchGithubWorkflow('auto-ingest.yml', inputs).catch(() => null);

  let trigger;
  try {
    trigger = await checkDriveInbox(now, poll.dispatched_at);
  } catch (e) {
    // Keep Pushover credentials in Actions. Limit repeated Drive outage alerts.
    if (!poll.alerted_at || now - Date.parse(poll.alerted_at) >= 3_600_000) {
      const notice = await dispatch({ stage: 'check_failed' });
      if (notice?.ok) await record('alerted_at');
    }
    return failed(e instanceof ProbeError ? e.message : 'Check Drive configuration and connectivity');
  }
  if (trigger === 'idle' || trigger === 'disabled') return Response.json({ result: trigger });

  const result = await dispatch({ stage: 'assets_only', trigger });
  if (!result) return failed('GitHub unavailable');
  if (!result.ok) return failed(result.error);
  if ((await record('dispatched_at')).error) return failed('Dispatched but could not save dispatch time');
  return Response.json({ result: trigger }, { status: 202 });
}
