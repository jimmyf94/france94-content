/** Server-side, read-only Instagram Audio API. Audio previews are temporary. */
import { graphApiVersion, requireInstagramEnv } from '@fr94/publishing/instagram-graph';
import { MusicError, type MusicTrack } from './types';

type AudioType = 'music' | 'original_sound';
type RecordData = Record<string, unknown>;
const graphId = /^[1-9]\d{0,19}$/;
const unavailable = () => new MusicError('unavailable', 'Instagram audio is unavailable. Try again later.');
const record = (value: unknown): value is RecordData =>
  !!value && typeof value === 'object' && !Array.isArray(value);

// https://developers.facebook.com/documentation/instagram-platform/content-publishing/audio-api
async function read(path: string, params: Record<string, string> = {}) {
  let env;
  try {
    env = requireInstagramEnv();
    if (!graphId.test(env.igUserId)) throw new Error();
  } catch {
    throw new MusicError('unconfigured', 'Connect your Instagram professional account via Facebook Login.');
  }
  const version = graphApiVersion();
  const api = /^v\d{1,3}\.0$/.test(version) && Number(version.slice(1)) >= 25 ? version : 'v25.0';
  const query = new URLSearchParams({ user_id: env.igUserId, ...params });
  let response: Response;
  let data: unknown;
  try {
    response = await fetch(`https://graph.facebook.com/${api}/${path}?${query}`, {
      method: 'GET', headers: { Authorization: `Bearer ${env.accessToken}` },
      cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(8_000),
    });
    data = await response.json().catch(() => null);
  } catch {
    throw unavailable();
  }
  // Graph can include credentials in errors and paging links. Expose only selected fields.
  const error = record(data) && data.error;
  if (!response.ok || error) {
    const code = record(error) ? error.code : undefined;
    if (response.status === 429 || code === 4 || code === 17 || code === 32 || code === 613) {
      throw new MusicError('rate_limit', 'Instagram has temporarily limited audio requests. Try again later.');
    }
    if (response.status === 401 || response.status === 403 || code === 190 || code === 10 || code === 200) {
      throw new MusicError('forbidden', 'Check the Instagram connection and publishing permissions in Facebook Login.');
    }
    if (code === 100 || response.status === 404) {
      throw new MusicError('invalid', 'Instagram could not find this audio for the connected account.');
    }
    throw unavailable();
  }
  if (!record(data)) throw unavailable();
  return data;
}

export function mediaUrl(value: unknown, platformLink = false) {
  if (typeof value !== 'string' || !URL.canParse(value)) return;
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
      [...url.searchParams.keys()].some(key => key.toLowerCase() === 'access_token')) return;
  if (platformLink ? ['www.instagram.com', 'instagram.com', 'm.instagram.com'].includes(url.hostname)
    : /(^|\.)(fbcdn\.net|cdninstagram\.com)$/.test(url.hostname)) return url.href;
}

const label = (value: unknown) => typeof value === 'string' ? value.trim().slice(0, 256) : '';

function parseTrack(row: unknown, type?: AudioType): MusicTrack | undefined {
  if (!record(row) || typeof row.audio_id !== 'string' || !graphId.test(row.audio_id)) return;
  const username = label(row.ig_username);
  const original = row.audio_type === 'original_sound' || type === 'original_sound' || !!username;
  const duration = row.duration_in_ms;
  return {
    provider: 'instagram', id: row.audio_id,
    title: label(row.title) || (original ? 'Original audio' : 'Untitled track'),
    artist: label(row.display_artist) || (username ? '@' + username : 'Instagram'),
    durationMs: typeof duration === 'number' && Number.isSafeInteger(duration) && duration > 0 ? duration : undefined,
    cover: mediaUrl(row.cover_artwork_thumbnail_uri ?? row.cover_artwork_thumbnail_url ?? row.profile_picture_url),
    previewUrl: mediaUrl(row.download_url),
    openUrl: mediaUrl(row.on_platform_audio_preview_link, true),
    adsEligible: typeof row.is_ads_eligible === 'boolean' ? row.is_ads_eligible : undefined,
  };
}

export async function searchInstagram(query: string, type: AudioType): Promise<MusicTrack[]> {
  // Omitting search_query selects Meta's trends in provider rank order.
  const keyword = query.trim();
  const data = await read('ig_audio', { audio_type: type, ...(keyword && { search_query: keyword }) });
  const rows = data.audio ?? data.data;
  if (!Array.isArray(rows)) throw unavailable();
  const tracks = new Map<string, MusicTrack>();
  for (const row of rows) {
    const track = parseTrack(row, type);
    if (track && !tracks.has(track.id)) tracks.set(track.id, track);
  }
  if (rows.length && !tracks.size) throw unavailable();
  return [...tracks.values()];
}

export async function getInstagramAudio(id: string): Promise<MusicTrack> {
  if (!graphId.test(id)) throw new MusicError('invalid', 'Invalid Instagram audio ID.');
  const track = parseTrack(await read(id));
  if (track?.id !== id) throw unavailable();
  return track;
}
