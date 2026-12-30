import type { NextRequest } from 'next/server';
import { CustomFontError, listCustomFonts, MAX_FONT_BYTES, storeCustomFont } from '@fr94/reel-font-storage';
import { getSupabaseServiceRole } from '@/lib/supabase-server';
import { reelResponse, reviewAccess } from '@/lib/weekly-reels-server';

export const runtime = 'nodejs';

function failure(error: unknown) {
  if (error instanceof CustomFontError) return reelResponse({ error: error.message }, error.status);
  return reelResponse({ error: 'Could not open private font storage. Try again.' }, 503);
}

export async function GET(req: NextRequest) {
  const denied = await reviewAccess(req);
  if (denied) return denied;
  try {
    return reelResponse({ fonts: await listCustomFonts(getSupabaseServiceRole()) });
  } catch (error) { return failure(error); }
}

export async function POST(req: NextRequest) {
  const denied = await reviewAccess(req);
  if (denied) return denied;
  if (req.headers.get('origin') !== req.nextUrl.origin ||
      req.headers.get('content-type')?.split(';')[0].trim() !== 'multipart/form-data') {
    return reelResponse({ error: 'Upload a font from Studio.' }, 403);
  }
  if (Number(req.headers.get('content-length')) > MAX_FONT_BYTES + 65536) {
    return reelResponse({ error: 'Choose a font up to 3 MiB.' }, 413);
  }
  const files = await req.formData().then(form => form.getAll('file')).catch(() => []);
  const file = files[0];
  if (files.length !== 1 || !file || typeof file === 'string') {
    return reelResponse({ error: 'Choose one font file.' }, 400);
  }
  if (file.size > MAX_FONT_BYTES) return reelResponse({ error: 'Choose a font up to 3 MiB.' }, 413);
  try {
    const font = await storeCustomFont(getSupabaseServiceRole(), file.name, Buffer.from(await file.arrayBuffer()));
    return reelResponse({ font }, 201);
  } catch (error) { return failure(error); }
}
