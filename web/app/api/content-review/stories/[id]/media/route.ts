import { type NextRequest, NextResponse } from 'next/server';

import { assertReviewAuthorized } from '@/lib/review-auth';
import { isStoryId, storyResponse } from '@/lib/strava-stories';
import { getSupabaseServiceRole } from '@/lib/supabase-server';

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const denied = assertReviewAuthorized(req);
  if (denied) return denied;
  const { id } = await params;
  if (!isStoryId(id)) return storyResponse({ error: 'Invalid Story' }, 400);

  const db = getSupabaseServiceRole();
  const version = req.nextUrl.searchParams.get('v');
  if (version !== null && !/^\d{1,9}$/.test(version)) return storyResponse({ error: 'Invalid preview' }, 400);
  const query = db.from('strava_story_matches')
    .select('id,activity_date,media_type,media_id').eq('id', id).eq('refresh_requested', false).in('status', ['ready', 'shared', 'dismissed']);
  if (version !== null) query.eq('attempts', Number(version));
  const { data, error } = await query.maybeSingle();
  if (error) return storyResponse({ error: 'Could not load Story' }, 503);
  if (!data) return storyResponse({ error: 'Story unavailable' }, 404);

  const extension = data.media_type === 'video' ? '.mp4' : '.jpg';
  const download = req.nextUrl.searchParams.get('download') === '1';
  const signed = await db.storage.from('strava-stories').createSignedUrl((data.media_id ?? data.id) + extension, 600,
    download ? { download: 'France94-' + data.activity_date + '-' + data.id + extension } : {});
  if (!signed.data?.signedUrl) return storyResponse({ error: 'Story media unavailable' }, 503);

  const res = NextResponse.redirect(signed.data.signedUrl, 307);
  res.headers.set('Cache-Control', 'private, no-store');
  res.headers.set('Referrer-Policy', 'no-referrer');
  return res;
}
