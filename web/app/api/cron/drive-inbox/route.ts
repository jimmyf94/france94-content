import { createHash } from 'node:crypto';

import { checkDriveInbox, ProbeError } from '../../../../../scripts/check-drive-inbox';
import { dispatchGithubWorkflow, recoverQueuedIngest } from '../../../../lib/github-dispatch';
import { getSupabaseServiceRole } from '../../../../lib/supabase-server';

export const runtime = 'nodejs';
export const maxDuration = 120;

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
    .select('*').maybeSingle();
  if (error) return failed('Ticket verification failed');
  if (!poll) return unauthorized();

  // Optional deployment check, requested explicitly with a fresh one-use ticket.
  // Normal inbox polls skip this branch. No draft, media, or job is touched.
  if (request.headers.get('x-inbox-check') === 'story-account') {
    const { getStoryAccount, StoryGraphError } = await import('../../../../../scripts/lib/publishing/instagram-story');
    try {
      const { username } = await getStoryAccount();
      return Response.json({ username }, { headers: { 'Cache-Control': 'private, no-store' } });
    } catch (e) {
      return failed(e instanceof StoryGraphError ? e.message : 'Account check failed');
    }
  }

  // Private format check for pending videos from older renderers. Only the
  // service ticket can warm the cache. Never sign a URL, tag or post to Meta.
  if (request.headers.get('x-inbox-check') === 'story-videos') {
    const { storyVideoPath, StoryVideoError } = await import('../../../../lib/story-video');
    const current = await db.from('strava_story_matches').select('id,attempts,media_id')
      .eq('status', 'ready').eq('refresh_requested', false).eq('media_type', 'video')
      .order('activity_date', { ascending: false }).limit(2);
    if (current.error) return failed('Could not check pending videos');
    const prepared = await Promise.allSettled(current.data.map(v => storyVideoPath(db, v.media_id ?? v.id, v.attempts)));
    const ready = prepared.filter(v => v.status === 'fulfilled').length;
    const failures = prepared.flatMap(v => v.status === 'fulfilled' ? []
      : [v.reason instanceof StoryVideoError ? v.reason.step : 'unknown']);
    return Response.json({ checked: prepared.length, ready, failures }, { headers: { 'Cache-Control': 'private, no-store' } });
  }

  // One-off catalogue comparison for the latest review. Same single-use
  // authorization as the account check. Normal polls never call either API.
  if (request.headers.get('x-inbox-check') === 'weekly-music') {
    const { compareTracks, reelBrief, titlesOnly } = await import('../../../../lib/music/compare');
    try {
      const current = await db.from('weekly_reel_reviews').select('id,attempts,week_start,duration_seconds')
        .eq('status', 'ready').order('week_start', { ascending: false }).limit(1).maybeSingle();
      if (current.error || !current.data) return failed('No current weekly review');
      const reel = current.data;
      const music = await compareTracks(await reelBrief(db, reel), Number(reel.duration_seconds));
      return Response.json({ week: reel.week_start, version: reel.attempts, ...titlesOnly(music) },
        { headers: { 'Cache-Control': 'private, no-store' } });
    } catch {
      return failed('Music comparison unavailable');
    }
  }

  // Explicit private preview warm-up. Only the latest ready revision and a
  // track already selected for it qualify. No playback URLs leave this route.
  if (request.headers.get('x-inbox-check') === 'weekly-beat-edit') {
    const { planBeatEdit, renderBeatEdit } = await import('../../../../lib/music/beat-edit');
    const { MusicError } = await import('../../../../lib/music/types');
    try {
      const input = await request.json();
      const current = await db.from('weekly_reel_reviews').select('id,attempts,week_start,duration_seconds,photo_count,status')
        .eq('status', 'ready').order('week_start', { ascending: false }).limit(1).maybeSingle();
      const reel = current.data;
      if (!reel || reel.week_start !== input.week || reel.attempts !== input.attempts ||
          typeof input.audioId !== 'string' || !/^[1-9]\d{0,19}$/.test(input.audioId)) return failed('Check the latest review');
      const pick = await db.from('studio_music_picks').select('cue_ms').match({
        reel_id: reel.id, attempts: reel.attempts, provider: 'instagram', track_id: input.audioId,
      }).limit(1).maybeSingle();
      if (!pick.data) return failed('Select this track first');
      const plan = await planBeatEdit(reel, input.audioId, pick.data.cue_ms ?? undefined);
      await renderBeatEdit(db, reel, plan);
      const { title, artist, cueMs, bpm, confidence, duration, moved, cuts, trackSeconds } = plan.result;
      return Response.json({ week: reel.week_start, title, artist, cueMs, bpm, confidence, duration, moved, cuts, trackSeconds },
        { headers: { 'Cache-Control': 'private, no-store' } });
    } catch (e) {
      return failed(e instanceof MusicError ? e.message : 'Preview preparation failed');
    }
  }

  const record = (key: 'dispatched_at' | 'alerted_at' | 'stories_dispatched_at' | 'weekly_reels_dispatched_at', runId?: number) =>
    db.from('drive_inbox_poll').update({
      [key]: new Date(now).toISOString(),
      ...(key === 'dispatched_at' && 'ingest_run_id' in poll ? { ingest_run_id: runId ?? null } : {}),
    }).eq('request_id', poll.request_id);
  const dispatch = (inputs: Record<string, string>) =>
    dispatchGithubWorkflow('auto-ingest.yml', inputs).catch(() => null);

  let trigger;
  try {
    trigger = await checkDriveInbox(now, poll.dispatched_at, async dispatched => {
      // Allow one early recovery, then back off during longer GitHub outages.
      // The independent database alert keeps the original waiting time.
      const first = Date.parse(poll.ingest_wait_since ?? '');
      if (first < dispatched && now - dispatched < 60 * 60_000) return true;
      if (!poll.ingest_run_id) return false; // Older 204 dispatch, no safe ID to cancel.
      // A cancellation request is asynchronous. On the next poll, confirm the
      // terminal status and re-check Drive before dispatching a replacement.
      return await recoverQueuedIngest(poll.ingest_run_id, now) !== 'finished';
    });
  } catch (e) {
    // Keep Pushover credentials in Actions. Limit repeated Drive outage alerts.
    if (!poll.alerted_at || now - Date.parse(poll.alerted_at) >= 3_600_000) {
      const notice = await dispatch({ stage: 'check_failed' });
      if (notice?.ok) await record('alerted_at');
    }
    return failed(e instanceof ProbeError ? e.message : 'Check Drive configuration and connectivity');
  }
  if (trigger === 'disabled') return Response.json({ result: trigger });
  if (trigger === 'idle') {
    // Keep the existing inbox operational during deploys, before the Story migration.
    // A media batch takes priority. An idle poll also catches overlays that arrive later.
    const lastStoryDispatch = Date.parse(poll.stories_dispatched_at);
    if ('stories_dispatched_at' in poll && (!lastStoryDispatch || now - lastStoryDispatch >= 10 * 60_000)) {
      const { data: due, error: checkError } = await db.from('strava_story_matches')
        .select('activity_id').eq('due', true).limit(1);
      if (checkError) return failed('Could not check Story matches');
      const previews = !due?.length && await db.from('strava_story_options').select('id').eq('due', true).limit(1);
      if (due?.length || (previews && previews.data?.length)) {
        const job = await dispatchGithubWorkflow('strava-stories.yml').catch(() => null);
        if (!job?.ok) return failed('Could not dispatch Story preparation');
        if ((await record('stories_dispatched_at')).error) return failed('Could not save Story dispatch time');
        return Response.json({ result: 'stories' }, { status: 202 });
      }
    }
    // Scheduled Sunday recaps and explicit recuts require a complete export and eligible footage.
    const lastWeekly = Date.parse(poll.weekly_reels_dispatched_at);
    if ('weekly_reels_dispatched_at' in poll && (!lastWeekly || now - lastWeekly >= 15 * 60_000)) {
      const due = await db.from('weekly_reel_queue').select('week_start').limit(1);
      if (due.error) return failed('Could not check weekly Reels');
      if (due.data?.length) {
        const job = await dispatchGithubWorkflow('weekly-reels.yml').catch(() => null);
        if (!job?.ok) return failed('Could not dispatch weekly Reel');
        if ((await record('weekly_reels_dispatched_at')).error) return failed('Could not save weekly Reel dispatch time');
        return Response.json({ result: 'weekly_reel' }, { status: 202 });
      }
    }
    return Response.json({ result: trigger });
  }

  const result = await dispatch({ stage: 'assets_only', trigger });
  if (!result) return failed('GitHub unavailable');
  if (!result.ok) return failed(result.error);
  if ((await record('dispatched_at', result.runId)).error) return failed('Dispatched but could not save dispatch time');
  return Response.json({ result: trigger }, { status: 202 });
}
