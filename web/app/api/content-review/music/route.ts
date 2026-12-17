import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { getEpidemicTrack, previewEpidemic, searchEpidemic } from '@/lib/music/epidemic';
import { getInstagramAudio, searchInstagram } from '@/lib/music/instagram';
import { compareTracks, reelBrief } from '@/lib/music/compare';
import { musicFailure, revision, studioRequest, visibleRevision } from '@/lib/music/server';
import { type MusicTrack, MusicError } from '@/lib/music/types';
import { getSupabaseServiceRole } from '@/lib/supabase-server';
import { reelResponse, reviewActor } from '@/lib/weekly-reels-server';

export const runtime = 'nodejs';
export const maxDuration = 30;

const epidemicId = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
const ref = z.discriminatedUnion('provider', [
  z.object({ provider: z.literal('instagram'), id: z.string().regex(/^[1-9]\d{0,19}$/) }).strict(),
  z.object({ provider: z.literal('epidemic'), id: epidemicId }).strict(),
]);

const action = z.discriminatedUnion('action', [
  z.object({ action: z.literal('library'), reel: revision.optional() }).strict(),
  z.object({ action: z.literal('search'), source: z.enum(['music', 'original_sound', 'epidemic']),
    query: z.string().trim().max(200) }).strict(),
  z.object({ action: z.literal('compare'), reel: revision, instagramOnly: z.boolean().optional(), refs: z.object({
    instagram: z.array(z.string().regex(/^[1-9]\d{0,19}$/)).max(3),
    epidemic: z.array(epidemicId).max(3),
  }).strict().optional() }).strict(),
  z.object({ action: z.literal('match'), reel: revision, source: z.enum(['instagram', 'epidemic']).optional() }).strict(),
  z.object({ action: z.literal('preview'), id: epidemicId, duration: z.number().positive().max(60) }).strict(),
  z.object({ action: z.literal('favorite'), track: ref, save: z.boolean() }).strict(),
  z.object({ action: z.literal('select'), reel: revision, track: ref.nullable(),
    cueMs: z.int().min(0).max(600000).optional() }).strict()
    .refine(input => input.cueMs === undefined || input.track?.provider === 'instagram'),
  z.object({ action: z.literal('refresh'), track: ref }).strict(),
]);

export async function POST(req: NextRequest) {
  const actor = await reviewActor(req);
  if (actor instanceof Response) return actor;
  if (!studioRequest(req)) return reelResponse({ error: 'Use Studio to choose music.' }, 403);
  const parsed = action.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return reelResponse({ error: 'Invalid music request.' }, 400);
  const input = parsed.data;
  const user = actor.id;
  const find = (track: Pick<MusicTrack, 'provider' | 'id'>) => track.provider === 'instagram'
    ? getInstagramAudio(track.id) : getEpidemicTrack(track.id, user);
  const db = getSupabaseServiceRole();
  const favorites = 'studio_music_favorites';
  const picks = 'studio_music_picks';
  try {
    switch (input.action) {
      case 'search':
        return reelResponse({ tracks: input.source === 'epidemic'
          ? await searchEpidemic(input.query, user) : await searchInstagram(input.query, input.source) });
      case 'preview':
        return reelResponse(await previewEpidemic(input.id, user, input.duration));
      case 'refresh':
        return reelResponse({ track: await find(input.track) });
      case 'library': {
        const { reel } = input;
        if (reel) await visibleRevision(reel);
        const [saved, selection] = await Promise.all([
          db.from(favorites).select('provider,id:track_id').eq('user_id', user).order('created_at', { ascending: false }),
          reel ? db.from(picks).select('provider,id:track_id,cueMs:cue_ms').eq('user_id', user)
            .eq('reel_id', reel.id).eq('attempts', reel.attempts).maybeSingle() : null,
        ]);
        if (saved.error || selection?.error) throw new Error();
        return reelResponse({ favorites: saved.data, selection: selection?.data ?? null,
          owner: actor.owner, epidemic: !!process.env.EPIDEMIC_SOUND_API_KEY?.trim() });
      }
      case 'favorite': {
        const { id, provider } = input.track;
        const key = { user_id: user, provider, track_id: id };
        const { error } = input.save ? await db.from(favorites).upsert(key, { ignoreDuplicates: true }) :
          await db.from(favorites).delete().match(key);
        if (error) throw new Error();
        return reelResponse({ saved: input.save });
      }
      case 'compare':
      case 'match': {
        const reel = await visibleRevision(input.reel);
        const brief = await reelBrief(db, reel);
        if (input.action === 'compare') {
          return reelResponse(await compareTracks(brief, Number(reel.duration_seconds), user, input.refs, input.instagramOnly));
        }
        const provider = input.source ?? (process.env.EPIDEMIC_SOUND_API_KEY?.trim() ? 'epidemic' : 'instagram');
        if (provider === 'epidemic') {
          return reelResponse({ brief, provider, tracks: await searchEpidemic(brief.query, user) });
        }
        // Keep only style matches, then put tracks present in today's trend list first.
        const [matches, trending] = await Promise.all([
          searchInstagram(brief.genre, 'music'), searchInstagram('', 'music').catch(() => []),
        ]);
        const trendIds = new Set(trending.map(track => track.id));
        const tracks = matches.map(t => trendIds.has(t.id) ? { ...t, tags: ['Trending'] } : t);
        tracks.sort((a, b) => Number(trendIds.has(b.id)) - Number(trendIds.has(a.id)));
        return reelResponse({ brief, provider, tracks });
      }
      case 'select': {
        const reel = await visibleRevision(input.reel);
        if (reel.status !== 'ready') return reelResponse({ error: 'Reopen this draft first.' }, 409);
        const key = { user_id: user, reel_id: reel.id, attempts: reel.attempts };
        const track = input.track && await find(input.track);
        const { error } = track
          ? await db.from(picks).upsert({ ...key, provider: track.provider, track_id: track.id, cue_ms: input.cueMs ?? null })
          : await db.from(picks).delete().match(key);
        if (error) return reelResponse({ error: 'Couldn’t change the selection. Check the latest draft.' }, 409);
        return reelResponse({ track });
      }
    }
  } catch (e) {
    return musicFailure(e);
  }
}
