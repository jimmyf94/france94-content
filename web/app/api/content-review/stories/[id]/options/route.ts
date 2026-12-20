import { type NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { dispatchGithubWorkflow } from '@/lib/github-dispatch';
import { getSupabaseServiceRole } from '@/lib/supabase-server';
import { storyResponse } from '@/lib/strava-stories';
import { type ReelContext, reviewAccess } from '@/lib/weekly-reels-server';

const pick = z.object({
  asset: z.string().uuid(), attempts: z.number().int().positive(), revision: z.string().uuid(),
  action: z.enum(['prepare', 'select', 'regenerate']).default('regenerate'),
  preview: z.string().uuid().optional(),
}).strict().refine(value => (value.action === 'select') === Boolean(value.preview));

export async function GET(req: NextRequest, { params }: ReelContext) {
  const { id } = await params;
  const denied = await reviewAccess(req, id);
  if (denied) return denied;
  const db = getSupabaseServiceRole();
  const { data, error } = await db.from('strava_story_options')
    .select('asset_id,media_type,selected,attempts,export_revision,preview_id,duration_seconds,failed,preparing')
    .eq('id', id).order('position').limit(3);
  if (error) return storyResponse({ error: 'Could not load choices' }, 503);
  const preview = req.nextUrl.searchParams.get('preview');
  if (preview === null) return storyResponse({
    options: data.map(row => ({
      asset_id: row.asset_id, media_type: row.media_type, selected: row.selected,
      attempts: row.attempts, export_revision: row.export_revision, preview_id: row.preview_id,
      duration_seconds: row.duration_seconds, failed: row.failed, preparing: row.preparing,
    })),
  });

  // Only serve a still-eligible render for this specific draft and version.
  const choice = data.find(row => !row.selected && row.preview_id && row.preview_id === preview
    && row.asset_id === req.nextUrl.searchParams.get('asset')
    && String(row.attempts) === req.nextUrl.searchParams.get('v'));
  if (!choice) return storyResponse({ error: 'Preview unavailable' }, 404);
  const path = choice.preview_id + (choice.media_type === 'video' ? '.mp4' : '.jpg');
  const signed = await db.storage.from('strava-stories').createSignedUrl(path, 600);
  if (!signed.data?.signedUrl) return storyResponse({ error: 'Cannot play this preview' }, 503);
  const res = NextResponse.redirect(signed.data.signedUrl, 307);
  res.headers.set('Cache-Control', 'private, no-store');
  res.headers.set('Referrer-Policy', 'no-referrer');
  return res;
}

export async function POST(req: NextRequest, { params }: ReelContext) {
  const { id } = await params;
  const denied = await reviewAccess(req, id);
  if (denied) return denied;
  if (req.headers.get('origin') !== req.nextUrl.origin || req.headers.get('content-type')?.split(';')[0] !== 'application/json')
    return storyResponse({error:'Open the draft in Studio'},403);
  const input = pick.safeParse(await req.json().catch(() => null));
  if (!input.success) return storyResponse({error:'Select a source first'},400);
  const { attempts, revision, asset, action, preview } = input.data;
  const { data, error } = await getSupabaseServiceRole().rpc('request_story_render', {
    p_id: id, p_attempts: attempts, p_revision: revision, p_asset: asset, p_action: action, p_preview: preview ?? null,
  });
  if (error) return storyResponse({error:'Could not queue this Story'},503);
  if (!data) return storyResponse({error:'Draft or media changed. Refresh first.'},409);
  if (action === 'select') return storyResponse({ selected: true });
  // The existing poll picks up the request if immediate dispatch is unavailable.
  await dispatchGithubWorkflow('strava-stories.yml').catch(() => null);
  return storyResponse({queued:true},202);
}
