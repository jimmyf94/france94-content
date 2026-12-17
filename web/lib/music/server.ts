import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { reelResponse, visibleReels } from '../weekly-reels-server';
import { MusicError } from './types';

export const revision = z.object({
  id: z.string().uuid(), attempts: z.int().positive().max(999999999),
}).strict();

export function studioRequest(req: NextRequest) {
  return req.headers.get('origin') === req.nextUrl.origin &&
    req.headers.get('content-type')?.split(';')[0].trim() === 'application/json';
}

export async function visibleRevision({ id, attempts }: z.infer<typeof revision>) {
  const { data, error } = await visibleReels().eq('id', id).eq('attempts', attempts).maybeSingle();
  if (error) throw new MusicError('unavailable', 'Could not load this Reel.');
  if (!data) throw new MusicError('invalid', 'Reel changed or no longer available. Refresh before continuing.');
  return data;
}

export function musicFailure(e: unknown) {
  if (e instanceof MusicError) {
    const status = { unconfigured: 503, forbidden: 403, rate_limit: 429, unavailable: 503, invalid: 400 };
    return reelResponse({ error: e.message, code: e.code }, status[e.code]);
  }
  return reelResponse({ error: 'Couldn’t load music. Try again.' }, 503);
}
