import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { getStoryAccount } from '@fr94/publishing/instagram-story';
import { cleanReel } from '@/lib/music/clean';
import { publishMusicReel } from '@/lib/music/publish';
import { musicFailure, revision, studioRequest, visibleRevision } from '@/lib/music/server';
import { MusicError } from '@/lib/music/types';
import { getSupabaseServiceRole } from '@/lib/supabase-server';
import { reelFilename } from '@/lib/weekly-reels';
import { type ReelContext, reelResponse, reviewActor } from '@/lib/weekly-reels-server';

export const runtime = 'nodejs';
export const maxDuration = 110;

const attempts = revision.shape.attempts;
const action = z.discriminatedUnion('action', [
  z.object({ action: z.literal('clean'), attempts }).strict(),
  z.object({ action: z.literal('account'), attempts }).strict(),
  z.object({
    action: z.literal('publish'), attempts, username: z.string().regex(/^[a-zA-Z0-9._]{1,30}$/),
    audioId: z.string().regex(/^[1-9]\d{0,19}$/), caption: z.string().max(2200), confirm: z.literal(true),
  }).strict(),
]);

export async function POST(req: NextRequest, { params }: ReelContext) {
  const { id } = await params;
  const actor = await reviewActor(req, id);
  if (actor instanceof Response) return actor;
  if (!studioRequest(req)) return reelResponse({ error: 'Confirm from Studio.' }, 403);
  const parsed = action.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return reelResponse({ error: 'Confirm this version first.' }, 400);
  const input = parsed.data;
  if (input.action !== 'clean' && !actor.owner) return reelResponse({ error: 'Owner access required.' }, 403);
  const db = getSupabaseServiceRole();
  const version = { id, attempts: input.attempts };
  try {
    if (input.action === 'publish') {
      return reelResponse(await publishMusicReel(db, { ...input, id, actor: actor.id }));
    }
    const reel = await visibleRevision(version);
    if (input.action === 'account') {
      const row = await db.from('weekly_reel_drafts').select('music_submit_at,music_media_id')
        .eq('id', id).eq('attempts', input.attempts).maybeSingle();
      if (row.error || !row.data || reel.status !== 'ready' || row.data.music_submit_at) {
        return reelResponse({ error: 'Check the posting status in Instagram before continuing.' }, 409);
      }
      const account = await getStoryAccount();
      return reelResponse({ username: account.username });
    }
    const path = await cleanReel(db, id, input.attempts);
    await visibleRevision(version);
    const filename = reelFilename(reel).replace('.mp4', '-silent.mp4');
    const signed = await db.storage.from('weekly-reels').createSignedUrl(path, 300, { download: filename });
    if (signed.error || !signed.data?.signedUrl) throw new Error();
    return reelResponse({ url: signed.data.signedUrl, filename });
  } catch (e) {
    if (input.action === 'publish') {
      return reelResponse({ state: 'uncertain', message: 'Check Instagram before taking any further action.' }, 503);
    }
    if (input.action === 'account' && !(e instanceof MusicError)) return reelResponse({ error: 'Couldn’t verify Instagram publishing access.' }, 503);
    return musicFailure(e);
  }
}
