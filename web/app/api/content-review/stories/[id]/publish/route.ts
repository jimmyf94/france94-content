import { after, type NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';

import { isEmailAllowlisted } from '@/lib/auth-allowlist';
import { hasContentAppAccess } from '@/lib/auth-app-access';
import { assertReviewAuthorized } from '@/lib/review-auth';
import { isStoryId, storyResponse } from '@/lib/strava-stories';
import { runStoryPublish } from '@/lib/strava-story-publish';
import { getSupabaseServiceRole } from '@/lib/supabase-server';
import { createSupabaseMiddlewareClient } from '@/lib/supabase-ssr';

export const runtime = 'nodejs';
export const maxDuration = 300;

type Context = { params: Promise<{ id: string }> };
const confirmation = z.object({
  confirm: z.literal(true),
  username: z.string().regex(/^[a-zA-Z0-9._]{1,30}$/),
  attempts: z.number().int().positive(),
  export_revision: z.string().uuid(),
}).strict();

async function handle(req: NextRequest, { params }: Context, submit: boolean) {
  const denied = assertReviewAuthorized(req);
  if (denied) return denied;
  const { id } = await params;
  if (!isStoryId(id)) return storyResponse({ error: 'Invalid Story' }, 400);

  let approval;
  if (submit) {
    if (req.headers.get('origin') !== req.nextUrl.origin ||
        req.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') {
      return storyResponse({ error: 'Confirm from Studio' }, 403);
    }
    const parsed = confirmation.safeParse(await req.json().catch(() => null));
    if (!parsed.success) return storyResponse({ error: 'Review and confirm this version first' }, 400);
    approval = parsed.data;
  }

  // Verify the identity again at the point of publication. A review cookie, a
  // service key, or access to the content app alone cannot authorize a post.
  const auth = createSupabaseMiddlewareClient(req, NextResponse.next());
  const { data: { user }, error } = await auth.auth.getUser();
  if (error || !user?.email || !isEmailAllowlisted(user.email)) return storyResponse({ error: 'Unauthorized' }, 401);
  const owner = Array.isArray(user.app_metadata.apps) && user.app_metadata.apps.includes('*');
  if (!hasContentAppAccess(user) || (submit && !owner)) return storyResponse({ error: 'Forbidden' }, 403);

  try {
    const info = await runStoryPublish(getSupabaseServiceRole(), id,
      approval && { ...approval, actor: user.id }, owner, { defer: after });
    return storyResponse(info);
  } catch {
    // Includes storage and database outages. Do not treat lost responses as safe to retry.
    return storyResponse({ state: 'uncertain', username: null, message: 'Studio couldn’t verify the publishing status.' }, 503);
  }
}

export function GET(req: NextRequest, ctx: Context) {
  return handle(req, ctx, false);
}

export function POST(req: NextRequest, ctx: Context) {
  return handle(req, ctx, true);
}
