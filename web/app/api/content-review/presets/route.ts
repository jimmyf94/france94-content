import type { NextRequest } from 'next/server';
import { studioRequest } from '@/lib/music/server';
import { deleteReelPreset, listReelPresets, MAX_PRESET_BYTES, storeReelPreset } from '@/lib/reel-preset-storage';
import { getSupabaseServiceRole } from '@/lib/supabase-server';
import { TimelineError } from '@/lib/timeline-assets';
import { reelResponse, reviewAccess } from '@/lib/weekly-reels-server';

export const runtime = 'nodejs';

function failure(error: unknown) {
  if (error instanceof TimelineError) return reelResponse({ error: error.message }, error.status);
  return reelResponse({ error: 'Could not open private preset storage. Try again.' }, 503);
}

export async function GET(req: NextRequest) {
  const denied = await reviewAccess(req);
  if (denied) return denied;
  try {
    return reelResponse({ presets: await listReelPresets(getSupabaseServiceRole()) });
  } catch (error) { return failure(error); }
}

export async function POST(req: NextRequest) {
  const denied = await reviewAccess(req);
  if (denied) return denied;
  if (!studioRequest(req)) return reelResponse({ error: 'Save presets from Studio.' }, 403);
  const tooLarge = () => reelResponse({ error: 'This preset is too large.' }, 413);
  if (Number(req.headers.get('content-length')) > MAX_PRESET_BYTES) return tooLarge();
  let input: unknown;
  try {
    const bytes = await req.arrayBuffer();
    if (bytes.byteLength > MAX_PRESET_BYTES) return tooLarge();
    input = JSON.parse(new TextDecoder().decode(bytes));
  } catch { return reelResponse({ error: 'Invalid preset JSON.' }, 400); }
  try {
    return reelResponse({ preset: await storeReelPreset(getSupabaseServiceRole(), input) }, 201);
  } catch (error) { return failure(error); }
}

export async function DELETE(req: NextRequest) {
  const denied = await reviewAccess(req);
  if (denied) return denied;
  if (req.headers.get('origin') !== req.nextUrl.origin) return reelResponse({ error: 'Delete presets from Studio.' }, 403);
  try {
    await deleteReelPreset(getSupabaseServiceRole(), req.nextUrl.searchParams.get('id'));
    return reelResponse({ ok: true });
  } catch (error) { return failure(error); }
}
