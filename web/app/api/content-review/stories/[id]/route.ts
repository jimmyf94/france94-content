import type { NextRequest } from 'next/server';
import { z } from 'zod';

import { assertReviewAuthorized } from '@/lib/review-auth';
import { isStoryId, storyColumns, storyResponse } from '@/lib/strava-stories';
import { getSupabaseServiceRole } from '@/lib/supabase-server';

type Context = { params: Promise<{ id: string }> };
const patch = z.object({ status: z.enum(['ready', 'dismissed', 'shared']) }).strict();

async function review(req: NextRequest, { params }: Context, edit: boolean) {
  const denied = assertReviewAuthorized(req);
  if (denied) return denied;
  const { id } = await params;
  if (!isStoryId(id)) return storyResponse({ error: 'Invalid Story' }, 400);

  const db = getSupabaseServiceRole();
  const { data, error } = await db.from('strava_story_matches')
    .select(storyColumns).eq('id', id).in('status', ['ready', 'dismissed', 'shared']).maybeSingle();
  if (error) return storyResponse({ error: 'Could not load Story' }, 503);
  if (!data) return storyResponse({ error: 'Story unavailable' }, 404);
  if (!edit) return storyResponse({ item: data });

  const parsed = patch.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return storyResponse({ error: 'Invalid review action' }, 400);
  const { status } = parsed.data;
  if (status === data.status) return storyResponse({ item: data });
  if (data.status !== 'ready' && status !== 'ready') {
    return storyResponse({ error: 'Reopen this draft first' }, 409);
  }
  // This is a personal checklist. No job, schedule, public URL or Instagram API call.
  const result = await db.from('strava_story_drafts')
    .update({ status, reviewed_at: new Date().toISOString() })
    .eq('id', id).eq('status', data.status).eq('attempts', data.attempts).eq('refresh_requested', false)
    .is('ig_publish_token', null).is('ig_published_at', null).select('id').maybeSingle();
  if (result.error) return storyResponse({ error: 'Could not update Story' }, 503);
  if (!result.data) return storyResponse({ error: 'Draft changed. Refresh first.' }, 409);
  return storyResponse({ item: { ...data, status } });
}

export function GET(req: NextRequest, ctx: Context) {
  return review(req, ctx, false);
}

export function PATCH(req: NextRequest, ctx: Context) {
  return review(req, ctx, true);
}
