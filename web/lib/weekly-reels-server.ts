import { type NextRequest, NextResponse } from 'next/server';

import { isEmailAllowlisted } from '@/lib/auth-allowlist';
import { hasContentAppAccess } from '@/lib/auth-app-access';
import { assertReviewAuthorized } from '@/lib/review-auth';
import { getSupabaseServiceRole } from '@/lib/supabase-server';
import { createSupabaseMiddlewareClient } from '@/lib/supabase-ssr';
import { reviewStates, validReelId } from '@/lib/weekly-reels';

export type ReelContext = { params: Promise<{ id: string }> };

export function reelResponse(data: unknown, status = 200) {
  return Response.json(data, { status, headers: { 'Cache-Control': 'private, no-store' } });
}

export async function reviewActor(req: NextRequest, id?: string) {
  const denied = assertReviewAuthorized(req);
  if (denied) return denied;
  if (id !== undefined && !validReelId(id)) return reelResponse({ error: 'Invalid Reel' }, 400);
  const auth = createSupabaseMiddlewareClient(req, NextResponse.next());
  const { data: { user }, error } = await auth.auth.getUser();
  if (error || !user?.email || !isEmailAllowlisted(user.email)) return reelResponse({ error: 'Unauthorized' }, 401);
  if (!hasContentAppAccess(user)) return reelResponse({ error: 'Forbidden' }, 403);
  return { id: user.id, owner: Array.isArray(user.app_metadata.apps) && user.app_metadata.apps.includes('*') };
}

export async function reviewAccess(req: NextRequest, id?: string) {
  const actor = await reviewActor(req, id);
  return actor instanceof Response ? actor : null;
}

// Check the live view on every read so withdrawn source media cannot be signed.
export function visibleReels() {
  return getSupabaseServiceRole().from('weekly_reel_reviews')
    .select('id,week_start,week_end,week_number,video_count,photo_count,duration_seconds,status,rendered_at,attempts')
    .in('status', reviewStates);
}
