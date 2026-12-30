import type { NextRequest } from 'next/server';
import { beginImport, continueImport } from '@/lib/reel-import';
import { REEL_IMPORT_CHUNK } from '@/lib/reel-import-formats';
import { TimelineError } from '@/lib/timeline-assets';
import { reelResponse, reviewActor } from '@/lib/weekly-reels-server';

export const runtime = 'nodejs';
export const maxDuration = 60;

// Bound incoming bytes even when a proxy supplied no Content-Length.
async function read(req: NextRequest, limit: number) {
  const sizeError = () => new TimelineError('Import request is too large.', 413);
  if (Number(req.headers.get('content-length')) > limit) throw sizeError();
  const reader = req.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const parts: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(parts, size);
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw sizeError();
    }
    parts.push(value);
  }
}

async function ingest(req: NextRequest, first: boolean) {
  const actor = await reviewActor(req);
  if (actor instanceof Response) return actor;
  if (req.headers.get('origin') !== req.nextUrl.origin ||
      req.headers.get('content-type')?.split(';')[0].trim() !== (first ? 'application/json' : 'application/octet-stream')) {
    return reelResponse({ error: 'Import this file from Studio.' }, 403);
  }
  try {
    if (first) {
      const bytes = await read(req, 2048);
      let body: unknown;
      try { body = JSON.parse(bytes.toString('utf8')); }
      catch { return reelResponse({ error: 'Invalid import metadata.' }, 400); }
      return reelResponse(await beginImport(actor.id, body), 201);
    }
    const result = await continueImport(actor.id, req.headers.get('x-studio-import') ?? '',
      req.headers.get('content-range') ?? '', await read(req, REEL_IMPORT_CHUNK));
    return reelResponse(result, 'item' in result ? 201 : 200);
  } catch (error) {
    if (error instanceof TimelineError) return reelResponse({ error: error.message }, error.status);
    // Upstream errors can include the Drive session URL. Never return or log it.
    return reelResponse({ error: 'Could not complete the media import. Please try again.' }, 502);
  }
}

export function POST(req: NextRequest) { return ingest(req, true); }
export function PUT(req: NextRequest) { return ingest(req, false); }
