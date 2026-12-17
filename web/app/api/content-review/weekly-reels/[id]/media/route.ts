import { type NextRequest, NextResponse } from 'next/server';

import { getSupabaseServiceRole } from '@/lib/supabase-server';
import { reelFilename } from '@/lib/weekly-reels';
import { type ReelContext, reelResponse, reviewAccess, visibleReels } from '@/lib/weekly-reels-server';

export async function GET(req: NextRequest, { params }: ReelContext) {
  const { id } = await params;
  const denied = await reviewAccess(req, id);
  if (denied) return denied;
  const version = req.nextUrl.searchParams.get('v');
  if (!version || !/^[1-9]\d{0,8}$/.test(version)) return reelResponse({ error: 'Invalid preview version' }, 400);
  const { data, error } = await visibleReels().eq('id', id).eq('attempts', Number(version)).maybeSingle();
  if (error) return reelResponse({ error: 'Could not load Reel' }, 503);
  if (!data) return reelResponse({ error: 'Reel unavailable' }, 404);

  const download = req.nextUrl.searchParams.get('download') === '1';
  const signed = await getSupabaseServiceRole().storage.from('weekly-reels')
    .createSignedUrl(`${data.id}-${data.attempts}.mp4`, 600, download ? { download: reelFilename(data) } : {});
  if (!signed.data?.signedUrl) return reelResponse({ error: 'Reel media unavailable' }, 503);

  const res = NextResponse.redirect(signed.data.signedUrl, 307);
  res.headers.set('Cache-Control', 'private, no-store');
  res.headers.set('Referrer-Policy', 'no-referrer');
  return res;
}
