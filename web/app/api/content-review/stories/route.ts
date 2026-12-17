import type { NextRequest } from 'next/server';

import { assertReviewAuthorized } from '@/lib/review-auth';
import { storyColumns, storyResponse } from '@/lib/strava-stories';
import { getSupabaseServiceRole } from '@/lib/supabase-server';

export async function GET(req: NextRequest) {
  const denied = assertReviewAuthorized(req);
  if (denied) return denied;

  const { data, error } = await getSupabaseServiceRole().from('strava_story_matches')
    .select(storyColumns).eq('status', 'ready').order('created_at', { ascending: false });
  if (error) return storyResponse({ error: 'Could not load Stories' }, 503);
  return storyResponse({ items: data });
}
