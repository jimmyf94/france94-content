import type { NextRequest } from 'next/server';
import { z } from 'zod';

import { dispatchGithubWorkflow } from '@/lib/github-dispatch';
import { getSupabaseServiceRole } from '@/lib/supabase-server';
import { reviewStates } from '@/lib/weekly-reels';
import { type ReelContext, reelResponse, reviewAccess, visibleReels } from '@/lib/weekly-reels-server';

const action = z.object({
  status: z.enum(reviewStates),
  attempts: z.number().int().positive(),
}).strict();

async function review(req: NextRequest, { params }: ReelContext, edit: boolean) {
  const { id } = await params;
  const denied = await reviewAccess(req, id);
  if (denied) return denied;
  const { data, error } = await visibleReels().eq('id', id).maybeSingle();
  if (error) return reelResponse({ error: 'Could not load Reel' }, 503);
  if (!data && !edit) {
    const pending = await getSupabaseServiceRole().from('weekly_reel_drafts').select('id')
      .eq('id',id).eq('status','rendering').gt('remix',0).maybeSingle();
    if (pending.data) return reelResponse({rendering:true},202);
  }
  if (!data) return reelResponse({ error: 'Reel unavailable' }, 404);
  if (!edit && data.status === 'shared') {
    const receipt = await getSupabaseServiceRole().from('weekly_reel_drafts').select('music_media_id')
      .eq('id', id).eq('attempts', data.attempts).maybeSingle();
    return reelResponse({ item: { ...data, postedWithAudio: !!receipt.data?.music_media_id } });
  }
  if (!edit) return reelResponse({ item: data });

  const parsed = action.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return reelResponse({ error: 'Invalid review action' }, 400);
  const { status, attempts } = parsed.data;
  if (attempts !== data.attempts) return reelResponse({ error: 'Refresh to review the latest version' }, 409);
  if (status === data.status) return reelResponse({ item: data });
  if (data.status !== 'ready' && status !== 'ready') return reelResponse({ error: 'Reopen this draft first' }, 409);

  // This only updates the review checklist. Sharing a file never posts it.
  const result = await getSupabaseServiceRole().from('weekly_reel_drafts')
    .update({ status, reviewed_at: new Date().toISOString() })
    .eq('id', id).eq('status', data.status).eq('attempts', attempts).select('id').maybeSingle();
  if (result.error) return reelResponse({ error: 'Could not update Reel' }, 503);
  if (!result.data) return reelResponse({ error: 'Draft changed. Refresh first.' }, 409);
  return reelResponse({ item: { ...data, status } });
}

export async function POST(req: NextRequest, { params }: ReelContext) {
  const { id } = await params;
  const denied = await reviewAccess(req, id);
  if (denied) return denied;
  if (req.headers.get('origin') !== req.nextUrl.origin || req.headers.get('content-type')?.split(';')[0] !== 'application/json')
    return reelResponse({error:'Open the draft in Studio'},403);
  const input = z.object({action:z.literal('regenerate'), attempts:action.shape.attempts}).strict()
    .safeParse(await req.json().catch(() => null));
  if (!input.success) return reelResponse({error:'Invalid recut request'},400);
  const {data,error} = await getSupabaseServiceRole().rpc('request_weekly_remix', {
    p_id:id, p_attempts:input.data.attempts,
  });
  if (error) return reelResponse({error:'Could not queue this Reel'},503);
  if (!data) return reelResponse({error:'Draft or footage changed. Refresh first.'},409);
  await dispatchGithubWorkflow('weekly-reels.yml').catch(() => null);
  return reelResponse({rendering:true},202);
}

export function GET(req: NextRequest, ctx: ReelContext) {
  return review(req, ctx, false);
}

export function PATCH(req: NextRequest, ctx: ReelContext) {
  return review(req, ctx, true);
}
