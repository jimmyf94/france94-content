import { createHash } from 'node:crypto';
import { z } from 'zod';
import { MusicError, type MusicTrack } from './types';

// https://developers.epidemicsound.com/docs/music/
const trackId = /^[a-zA-Z0-9_-]{1,64}$/;
const unavailable = () => new MusicError('unavailable', 'Epidemic Sound is unavailable. Try again later.');
const invalid = () => new MusicError('invalid', 'Epidemic Sound could not find this track or search.');

async function read(path: string, actorId?: string): Promise<unknown> {
  const key = process.env.EPIDEMIC_SOUND_API_KEY?.trim();
  if (!key) throw new MusicError('unconfigured', 'Set EPIDEMIC_SOUND_API_KEY on the Studio server to connect Epidemic Sound.');
  const headers: Record<string, string> = { Accept: 'application/json', Authorization: 'Bearer ' + key };
  if (actorId) {
    headers['x-partner-user-id'] = createHash('sha256').update('studio:epidemic:' + actorId).digest('hex');
  }
  let response: Response;
  try {
    response = await fetch('https://api.epidemicsound.com/v0/tracks/' + path, {
      method: 'GET', headers, cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(8_000),
    });
  } catch {
    throw unavailable();
  }
  if (response.status === 401 || response.status === 403) {
    throw new MusicError('forbidden', 'Check the Epidemic Sound API key and plan access.');
  }
  if (response.status === 402) {
    throw new MusicError('forbidden', 'No Epidemic Sound preview credits left. You can still search.');
  }
  if (response.status === 429) throw new MusicError('rate_limit', 'Epidemic Sound request limit reached. Try later.');
  if (response.status === 400 || response.status === 404) throw invalid();
  if (response.status === 503 && response.headers.has('Retry-After')) {
    throw new MusicError('unavailable', 'Epidemic Sound is processing this search. Try again in a minute.');
  }
  if (!response.ok) throw unavailable();
  return response.json().catch(() => { throw unavailable(); });
}

function mediaUrl(value?: string) {
  if (!value || !URL.canParse(value)) return;
  const url = new URL(value);
  if (url.protocol === 'https:' && !url.username && !url.password && !url.port &&
    /(^|\.)(epidemicsound\.com|epidemicsite\.com)$/.test(url.hostname)) return url.href;
}

const label = z.string().trim().min(1).max(256);
const tags = z.array(z.union([label, z.object({ name: label }).transform(item => item.name)])).nullish();
const trackSchema = z.object({
  id: z.string().regex(trackId), title: label,
  mainArtists: z.array(label).nullish(), featuredArtists: z.array(label).nullish(),
  length: z.number().positive().nullish(), bpm: z.number().nullish(),
  genres: tags, moods: tags, isExplicit: z.boolean().nullish(),
  images: z.object({ S: z.string().nullish(), default: z.string().nullish() }).nullish(),
});

function tracksFrom(rows: unknown): MusicTrack[] {
  if (!Array.isArray(rows)) throw unavailable();
  const tracks = new Map<string, MusicTrack>();
  for (const row of rows) {
    const { data } = trackSchema.safeParse(row);
    if (!data || tracks.has(data.id)) continue;
    const { id, title, mainArtists, featuredArtists, length, bpm, genres, moods, images, isExplicit } = data;
    const artists = [...new Set([...(mainArtists ?? []), ...(featuredArtists ?? [])])];
    tracks.set(id, {
      provider: 'epidemic', id, title, artist: artists.join(', ') || 'Epidemic Sound',
      durationMs: length ? Math.round(length * 1000) : undefined, bpm: bpm && bpm > 0 ? bpm : undefined,
      cover: mediaUrl(images?.S ?? images?.default ?? undefined),
      openUrl: 'https://www.epidemicsound.com/music/tracks/' + id + '/',
      tags: [...new Set([...(isExplicit ? ['Explicit'] : []), ...(genres ?? []), ...(moods ?? [])])],
    });
  }
  if (rows.length && !tracks.size) throw unavailable();
  return [...tracks.values()];
}

export async function searchEpidemic(query: string, actorId?: string, bpm?: number): Promise<MusicTrack[]> {
  const term = query.trim();
  if (term.length > 500) throw new MusicError('invalid', 'Limit your search to 500 characters.');
  // The provider's ascending relevance order would give us the weakest matches first.
  const params = new URLSearchParams({ limit: '20', sort: term ? 'Relevance' : 'Popularity', order: 'desc' });
  if (term) params.set('term', term);
  if (bpm) {
    params.set('bpmMin', String(bpm - 2));
    params.set('bpmMax', String(bpm + 2));
  }
  const result = await read('search?' + params, actorId);
  return tracksFrom(z.object({ tracks: z.array(z.unknown()) }).safeParse(result).data?.tracks);
}

export async function getEpidemicTrack(id: string, actorId?: string): Promise<MusicTrack> {
  if (!trackId.test(id)) throw invalid();
  const rows = await read('metadata?trackId=' + id, actorId);
  const track = tracksFrom(rows).find(item => item.id === id);
  if (!track) throw invalid();
  return track;
}

// Only request HLS after a user asks to listen. Successful /stream requests use
// 100 credits on Free. Highlights are optional and cost no credits.
// https://developers.epidemicsound.com/docs/report-usage/
export async function previewEpidemic(id: string, actorId: string, durationSeconds = 15) {
  if (!trackId.test(id) || !Number.isFinite(durationSeconds)) throw invalid();
  const duration = Math.max(5, Math.min(60, Math.ceil(durationSeconds)));
  const [stream, highlights] = await Promise.all([
    read(id + '/stream', actorId),
    read(id + '/highlights?duration=' + duration, actorId).catch(() => null),
  ]);
  const manifest = z.object({ url: z.string(), expires: z.string().nullish() }).safeParse(stream).data;
  const previewUrl = mediaUrl(manifest?.url);
  if (!previewUrl) throw unavailable();
  const expiresAt = manifest?.expires && Date.parse(manifest.expires) > Date.now() ? manifest.expires : undefined;
  const windows = z.object({ highlights: z.array(z.object({ from: z.int().nonnegative() })) });
  const highlightMs = windows.safeParse(highlights).data?.highlights[0]?.from;
  return { previewUrl, highlightMs, expiresAt };
}
