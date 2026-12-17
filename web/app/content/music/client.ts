import type { MusicTrack } from '@/lib/music/types';

export type TrackRef = Pick<MusicTrack, 'provider' | 'id'>;
export const reference = ({provider, id}: TrackRef): TrackRef => ({ provider, id });
export const keyFor = (track?: TrackRef | null) => track ? track.provider + '/' + track.id : '';
export const errorText = (e: unknown) => e instanceof Error ? e.message : 'Studio could not load that selection.';

export async function request<T>(body: object, url = '/api/content-review/music', signal?: AbortSignal): Promise<T> {
  const res = await fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body), cache: 'no-store', signal,
  });
  const result = await res.json().catch(() => null);
  if (!res.ok || !result) throw new Error(result?.error || result?.message || 'Check your connection and try again.');
  return result;
}
