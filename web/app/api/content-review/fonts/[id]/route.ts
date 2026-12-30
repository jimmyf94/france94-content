import type { NextRequest } from 'next/server';
import { CustomFontError, fontMimeType, loadCustomFont } from '@fr94/reel-font-storage';
import { getSupabaseServiceRole } from '@/lib/supabase-server';
import { reelResponse, reviewAccess } from '@/lib/weekly-reels-server';

export const runtime = 'nodejs';

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const denied = await reviewAccess(req);
  if (denied) return denied;
  const { id } = await params;
  try {
    const bytes = await loadCustomFont(getSupabaseServiceRole(), id);
    return new Response(new Uint8Array(bytes), {
      headers: {
        'Content-Type': fontMimeType(bytes),
        'Cache-Control': 'private, no-store',
        'Cross-Origin-Resource-Policy': 'same-origin',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  } catch (error) {
    if (error instanceof CustomFontError) return reelResponse({ error: error.message }, error.status);
    return reelResponse({ error: 'Could not open the uploaded font. Try again.' }, 503);
  }
}
