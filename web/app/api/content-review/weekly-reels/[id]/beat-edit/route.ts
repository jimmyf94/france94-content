import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { planBeatEdit, renderBeatEdit } from '@/lib/music/beat-edit';
import { musicFailure, revision, studioRequest, visibleRevision } from '@/lib/music/server';
import { getSupabaseServiceRole } from '@/lib/supabase-server';
import { reelFilename } from '@/lib/weekly-reels';
import { type ReelContext, reelResponse, reviewActor } from '@/lib/weekly-reels-server';

export const runtime = 'nodejs';
export const maxDuration = 120;

const edit = z.object({
  action: z.enum(['analyze', 'render']),
  attempts: revision.shape.attempts,
  audioId: z.string().regex(/^[1-9]\d{0,19}$/),
  cueMs: z.int().min(0).max(600000).optional(),
}).strict();

export async function POST(req: NextRequest, { params }: ReelContext) {
  const { id } = await params;
  const actor = await reviewActor(req, id);
  if (actor instanceof Response) return actor;
  if (!studioRequest(req)) return reelResponse({ error: 'Open the editor in Studio.' }, 403);
  const input = edit.safeParse(await req.json().catch(() => null));
  if (!input.success) return reelResponse({ error: 'Invalid edit settings.' }, 400);
  const { attempts, audioId, action, cueMs } = input.data;
  const db = getSupabaseServiceRole();
  try {
    const reel = await visibleRevision({ id, attempts });
    const savedPick = () => db.from('studio_music_picks').select('track_id').match({
      reel_id: id, attempts, user_id: actor.id, provider: 'instagram', track_id: audioId,
    }).maybeSingle();
    if (!(await savedPick()).data) return reelResponse({ error: 'Select the track again to edit this Reel.' }, 409);
    const plan = await planBeatEdit(reel, audioId, cueMs);
    if (action === 'analyze') return reelResponse(plan.result);
    const path = await renderBeatEdit(db, reel, plan);
    const [current, pick] = await Promise.all([visibleRevision({ id, attempts }), savedPick()]);
    if (current.status !== 'ready' || !pick.data) return reelResponse({ error: 'Selection changed. Reopen this draft first.' }, 409);
    const filename = reelFilename(reel).replace('.mp4', '-sync-' + plan.result.cueMs + 'ms-silent.mp4');
    const storage = db.storage.from('weekly-reels');
    const [preview, download] = await Promise.all([
      storage.createSignedUrl(path, 1800), storage.createSignedUrl(path, 1800, { download: filename }),
    ]);
    if (!preview.data?.signedUrl || !download.data?.signedUrl) throw new Error();
    return reelResponse({ ...plan.result, videoUrl: preview.data.signedUrl, downloadUrl: download.data.signedUrl, filename });
  } catch (e) { return musicFailure(e); }
}
