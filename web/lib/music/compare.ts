import type { SupabaseClient } from '@supabase/supabase-js';
import { getEpidemicTrack, searchEpidemic } from './epidemic';
import { getInstagramAudio, searchInstagram } from './instagram';
import { musicBrief } from './match';
import { MusicError, type MusicTrack } from './types';
import type { ComparisonRefs } from './comparison-refs';

// Matches the tempo in scripts/lib/weekly-reel-plan.ts. Scores affect audition
// order only. A matching tempo alone doesn't guarantee a matching downbeat.
const editBpm = 139;
type Brief = ReturnType<typeof musicBrief>;
type Group = { tracks: MusicTrack[]; error?: string };
type Reel = { id: string; attempts: number; week_start: string; duration_seconds: number };

export async function reelBrief(db: SupabaseClient, reel: Reel) {
  const snapshot = await db.from('weekly_reel_drafts').select('asset_ids').eq('id', reel.id)
    .eq('attempts', reel.attempts).maybeSingle();
  if (snapshot.error || !snapshot.data?.asset_ids?.length) throw new Error();
  const videos = await db.from('weekly_reel_videos').select('activity,visual_summary')
    .eq('week_start', reel.week_start).in('id', snapshot.data.asset_ids);
  if (videos.error || !videos.data.length) throw new MusicError('invalid', 'No eligible clips to match.');
  return musicBrief(videos.data);
}

function distinct(tracks: MusicTrack[], seconds: number) {
  const chosen: MusicTrack[] = [];
  const artists = new Set<string>();
  const extra: MusicTrack[] = [];
  for (const t of tracks) {
    if (t.provider === 'instagram' && !t.previewUrl) continue;
    if (t.durationMs && t.durationMs < seconds * 1000) continue;
    const artist = t.artist.toLowerCase().trim();
    if ([...chosen, ...extra].some(p => p.id === t.id ||
        (p.title.toLowerCase() === t.title.toLowerCase() && p.artist.toLowerCase().trim() === artist))) continue;
    (artists.has(artist) ? extra : chosen).push(t);
    artists.add(artist);
    if (chosen.length === 3) break;
  }
  return chosen.concat(extra).slice(0, 3);
}

async function fromInstagram(brief: Brief, seconds: number, pinned: string[]) {
  const prior = await Promise.all(pinned.map(id => getInstagramAudio(id).catch(() => null)));
  const fixed = prior.filter((t): t is MusicTrack => !!t?.previewUrl);
  if (distinct(fixed, seconds).length === 3) return fixed;
  const [style, trends] = await Promise.allSettled([
    searchInstagram(brief.genre, 'music'), searchInstagram('', 'music'),
  ]);
  if (style.status === 'rejected' && trends.status === 'rejected' && !fixed.length) throw style.reason;
  const matches = style.status === 'fulfilled' ? style.value : [];
  const popular = trends.status === 'fulfilled' ? trends.value : [];
  const trendIds = new Set(popular.map(t => t.id));
  const tag = (t: MusicTrack) => ({ ...t, tags: ['Trending'] });
  const overlap = matches.filter(t => trendIds.has(t.id)).map(tag);
  const trending = popular.map(tag);
  const eligible = (t: MusicTrack) => !!t.previewUrl && (!t.durationMs || t.durationMs >= seconds * 1_000);
  const styleMatches = matches.filter(eligible);
  // Try a trending option alongside the style picks even when the sets don't overlap.
  let pool = [...fixed, ...overlap, ...styleMatches.slice(0, 2), ...trending, ...styleMatches];
  if (distinct(pool, seconds).length < 3) {
    const more = await searchInstagram(brief.genre === 'techno' ? 'electronic' : 'techno', 'music').catch(() => []);
    pool = pool.concat(more);
  }
  if (distinct(pool, seconds).length < 3) {
    // Some tracks expose a preview only through their individual metadata.
    const ids = [...new Set([...matches, ...popular].filter(t => !t.previewUrl).map(t => t.id))].slice(0, 3);
    const fresh = await Promise.all(ids.map(id => getInstagramAudio(id).catch(() => null)));
    pool.push(...fresh.filter((t): t is MusicTrack => !!t?.previewUrl));
  }
  return distinct(pool, seconds);
}

async function fromEpidemic(brief: Brief, seconds: number, user: string | undefined, pinned: string[]) {
  const prior = await Promise.all(pinned.map(id => getEpidemicTrack(id, user).catch(() => null)));
  const fixed = prior.filter((t): t is MusicTrack => !!t);
  if (distinct(fixed, seconds).length === 3) return fixed;
  const exact = await searchEpidemic(brief.query, user, editBpm);
  const offset = (t: MusicTrack) => t.bpm ? Math.abs(t.bpm - editBpm) : Infinity;
  const pool = [...fixed, ...exact.sort((a,b) => offset(a) - offset(b))];
  if (distinct(pool, seconds).length < 3) pool.push(...await searchEpidemic(brief.query, user));
  return distinct(pool, seconds);
}

async function group(search: Promise<MusicTrack[]>): Promise<Group> {
  try {
    const tracks = await search;
    if (!tracks.length) return { tracks, error: 'No matching tracks with an in-Studio preview.' };
    return { tracks };
  } catch (e) {
    return { tracks: [], error: e instanceof MusicError ? e.message : 'Couldn’t load this catalogue.' };
  }
}

// Discovery and ID refresh never open an Epidemic stream or write a pick.
export async function compareTracks(brief: Brief, seconds: number, user?: string, refs?: ComparisonRefs, instagramOnly = false) {
  const [instagram, epidemic] = await Promise.all([
    group(fromInstagram(brief, seconds, refs?.instagram ?? [])),
    instagramOnly ? { tracks: [] } as Group : group(fromEpidemic(brief, seconds, user, refs?.epidemic ?? [])),
  ]);
  return { brief, instagram, epidemic };
}

// The authorized worker needs only public catalogue metadata. Never include
// private media, signed URLs, raw descriptions or the reviewer's identity.
export function titlesOnly({instagram, epidemic}: Awaited<ReturnType<typeof compareTracks>>) {
  const summarize = (g: Group) => ({
    error: g.error, tracks: g.tracks.map(({id, title, artist, tags, bpm}) => ({id, title, artist, tags, bpm})),
  });
  return { instagram: summarize(instagram), epidemic: summarize(epidemic) };
}
