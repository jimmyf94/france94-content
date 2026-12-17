import type { NextRequest } from 'next/server';

import { reelResponse, reviewAccess, visibleReels } from '@/lib/weekly-reels-server';

export async function GET(req: NextRequest) {
  const denied = await reviewAccess(req);
  if (denied) return denied;
  const { data, error } = await visibleReels().order('week_start', { ascending: false });
  if (error) return reelResponse({ error: 'Could not load weekly Reels' }, 503);
  return reelResponse({ items: data });
}
