'use client';

import { useEffect, useRef, useState, type RefObject } from 'react';
import type { MusicTrack } from '@/lib/music/types';
import type { WeeklyReel } from '@/lib/weekly-reels';
import { errorText, keyFor, reference, request, type TrackRef } from './client';
import { ReelSoundtrack } from './ReelSoundtrack';
import { useAudition } from './useAudition';

type Props = {
  reel?: WeeklyReel;
  video?: RefObject<HTMLVideoElement | null>;
  onPublished?: () => void;
  onBusy?: (busy: boolean) => void;
};
type Tab = 'music' | 'original_sound' | 'epidemic' | 'match' | 'favorites';
type Library = { favorites: TrackRef[]; selection: TrackRef | null; owner: boolean; epidemic: boolean };
type Search = { tracks: MusicTrack[]; provider?: string; brief?: { query: string; label: string; genre: string } };
const muted = 'text-xs text-[var(--muted)]';
const tabs = [
  ['music', 'Trending'], ['original_sound', 'Original sounds'],
  ['match', 'Match Reel'], ['epidemic', 'Epidemic'], ['favorites', 'Favorites'],
] as const;
const refresh = (track: TrackRef, signal: AbortSignal) =>
  request<{ track: MusicTrack }>({ action: 'refresh', track: reference(track) }, undefined, signal).then(r => r.track);

function byline(t: MusicTrack) {
  return [t.artist, t.bpm && t.bpm + ' BPM', t.tags?.slice(0, 2).join(' · '),
    t.adsEligible === true && 'Ads eligible', t.adsEligible === false && 'No ads'].filter(Boolean).join(' · ');
}

export function MusicPanel({ reel, video, onPublished, onBusy }: Props) {
  const [library, setLibrary] = useState<Library>();
  const [selection, setSelection] = useState<MusicTrack | null>(null);
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState('');
  const [tab, setTab] = useState<Tab>('music');
  const [input, setInput] = useState('');
  const [query, setQuery] = useState('');
  const [matchProvider, setMatchProvider] = useState<MusicTrack['provider']>();
  const [page, setPage] = useState(0);
  const [reload, setReload] = useState(0);
  const [limit, setLimit] = useState(reel ? 3 : 10);
  const [results, setResults] = useState<Search>();
  const [failure, setFailure] = useState('');
  const [unavailable, setUnavailable] = useState<TrackRef[]>([]);
  const favorites = useRef<TrackRef[]>([]);
  const { player, audition, error, stop } = useAudition(video, reel?.duration_seconds);
  const id = reel?.id;
  const attempts = reel?.attempts;
  const isMatch = tab === 'match';
  const matchInstagram = (matchProvider ?? results?.provider ?? (library?.epidemic ? 'epidemic' : 'instagram')) === 'instagram';
  const epidemic = tab === 'epidemic' || (isMatch && !matchInstagram);
  const instagram = tab === 'music' || tab === 'original_sound';
  const canEdit = !busy && !saving && !!library;

  useEffect(() => {
    const controller = new AbortController();
    const signal = controller.signal;
    async function init() {
      try {
        const data = await request<Library>({ action: 'library', reel: id ? { id, attempts } : undefined }, undefined, signal);
        if (signal.aborted) return;
        favorites.current = data.favorites;
        if (data.selection) {
          const selected = await refresh(data.selection, signal).catch(() => null);
          if (signal.aborted) return;
          setSelection(selected);
          if (!selected) setNotice('The saved track is unavailable. You can pick another.');
        }
        setLibrary(data);
      } catch (e) {
        if (!signal.aborted) setNotice('Couldn’t load your saved music. ' + errorText(e));
      }
    }
    void init();
    return () => controller.abort();
  }, [id, attempts]);

  const savedReady = tab !== 'favorites' || !!library;
  useEffect(() => {
    if (!savedReady) return;
    const controller = new AbortController();
    const signal = controller.signal;
    setResults(undefined);
    setFailure('');
    setUnavailable([]);
    setLimit(id ? 3 : 10);
    stop();
    async function load() {
      if (tab === 'favorites') {
        const entries = favorites.current.slice(page * 6, page * 6 + 6);
        const tracks = await Promise.all(entries.map(item => refresh(item, signal).catch(() => null)));
        if (!signal.aborted) {
          setUnavailable(entries.filter((_, i) => !tracks[i]));
          setResults({tracks: tracks.filter(t => t !== null)});
        }
        return;
      }
      const body = tab === 'match' ? { action: 'match', reel: {id, attempts}, source: matchProvider } : { action: 'search', source: tab, query };
      try {
        const data = await request<Search>(body, undefined, signal);
        if (!signal.aborted) setResults(data);
      } catch (e) {
        if (!signal.aborted) setFailure(errorText(e));
      }
    }
    void load();
    return () => controller.abort();
  }, [id, attempts, tab, page, query, reload, stop, savedReady, matchProvider]);

  function switchTab(next: Tab, term = '') {
    setTab(next);
    setPage(0);
    setInput(term);
    setQuery(term);
    setReload(n => n + 1);
  }

  async function favorite(track: TrackRef, save: boolean) {
    if (!library || !canEdit) return;
    setSaving(true);
    setNotice('');
    try {
      const item = reference(track);
      await request({ action: 'favorite', track: item, save });
      const next = save ? [item, ...library.favorites] : library.favorites.filter(t => keyFor(t) !== keyFor(item));
      favorites.current = next;
      setLibrary({ ...library, favorites: next });
      if (tab === 'favorites') {
        if (page && next.length <= page * 6) setPage(page - 1);
        setReload(n => n + 1);
      }
    } catch (e) { setNotice(errorText(e)); }
    finally { setSaving(false); }
  }

  async function select(track: MusicTrack | null) {
    if (!library || !canEdit || !id) return;
    setSaving(true);
    setNotice('');
    try {
      const pick = track && reference(track);
      const updated = await request<{track: MusicTrack | null}>({ action: 'select', track: pick, reel: {id, attempts} });
      setSelection(updated.track);
      setLibrary({ ...library, selection: pick });
    } catch (e) { setNotice(errorText(e)); }
    finally { setSaving(false); }
  }

  function row(track: MusicTrack, pinned = false) {
    const key = keyFor(track);
    const saved = library?.favorites.some(t => keyFor(t) === key);
    const selected = keyFor(selection) === key;
    const phase = player?.key === key ? player.phase : undefined;
    const preview = track.previewUrl || track.provider === 'epidemic';
    return (
      <div key={key} className="flex min-w-0 items-center gap-2 py-2.5">
        <button type="button" disabled={busy || !preview} title={!preview ? 'No in-app preview' : undefined}
          aria-label={(phase === 'playing' ? 'Stop ' : 'Preview ') + track.title}
          className="relative grid size-11 shrink-0 place-items-center overflow-hidden rounded-lg bg-[var(--border)] disabled:opacity-50"
          onClick={() => void audition(track)}>
          {track.cover && <img alt="" loading="lazy" referrerPolicy="no-referrer" src={track.cover}
            className="absolute inset-0 size-full object-cover opacity-50" onError={e => { e.currentTarget.hidden = true; }} />}
          <span aria-hidden className="relative text-white drop-shadow-lg">
            {phase === 'preparing' ? '…' : phase === 'playing' ? '■' : preview ? '▶' : '♫'}
          </span>
        </button>
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium" title={track.title}>{track.title}</p>
          <p className={muted + ' truncate'} title={byline(track)}>{byline(track)}</p>
          <div className={muted + ' flex flex-wrap gap-x-2'}>
            {track.openUrl && <a className="underline underline-offset-2" href={track.openUrl} target="_blank" rel="noreferrer">
              {track.provider === 'instagram' ? 'Instagram ↗' : 'Epidemic ↗'}
            </a>}
            {!preview && !track.openUrl && 'Preview unavailable'}
            {phase === 'play' && 'Tap play again'}
            {phase === 'playing' && <span className="text-[var(--accent)]">Playing preview</span>}
          </div>
        </div>
        <button className="min-h-11 min-w-8 text-xl text-[var(--accent)]" type="button" disabled={!canEdit}
          aria-label={(saved ? 'Unfavorite ' : 'Favorite ') + track.title} aria-pressed={!!saved}
          onClick={() => void favorite(track, !saved)}>{saved ? '★' : '☆'}</button>
        {reel && <button type="button" className="min-h-10 rounded-lg border border-[var(--border)] px-2 text-xs font-semibold disabled:opacity-50"
          disabled={!canEdit || (selected && !pinned)} onClick={() => void select(pinned ? null : track)}>
          {pinned ? 'Clear' : selected ? 'Saved' : 'Select'}
        </button>}
      </div>
    );
  }

  return (
    <section aria-label="Music selection" className="min-w-0 space-y-3">
      {reel && library && onPublished && (
        <div className="mb-4 border-b border-[var(--border)] pb-4">
          {selection ? <>
            <p className={muted}>Saved for week {reel.week_number} · {selection.provider === 'instagram' ? 'Instagram' : 'Epidemic Sound'}</p>
            {row(selection, true)}
          </> : <p className={muted + ' mb-2'}>Play a track over the muted Reel. Select saves your choice for this edit.</p>}
          <ReelSoundtrack key={keyFor(selection)} reel={reel} selected={selection} owner={library.owner} onClose={stop}
            onPublishing={value => { setBusy(value); onBusy?.(value); }} onPublished={onPublished} />
        </div>
      )}
      <div className="flex flex-wrap gap-1.5" aria-label="Catalogues">
        {tabs.map(([value, name]) => (reel || value !== 'match') && (
          <button key={value} type="button" disabled={busy || (value === 'favorites' && !library)}
            aria-pressed={tab === value} onClick={() => switchTab(value)}
            className={'min-h-9 rounded-lg px-2.5 text-xs font-medium ' + (tab === value
              ? 'bg-[var(--accent-muted)] text-[var(--accent)] ring-1 ring-[var(--ring)]'
              : 'bg-[var(--surface-2)] text-[var(--muted)] hover:text-white')}>
            {name}{value === 'favorites' && library ? ' · ' + library.favorites.length : ''}
          </button>
        ))}
      </div>
      {(instagram || tab === 'epidemic') && (
        <form className="flex gap-2" onSubmit={e => { e.preventDefault(); switchTab(tab, input.trim()); }}>
          <input type="search" value={input} onChange={e => setInput(e.target.value)} aria-label="Search tracks"
            className="min-w-0 flex-1 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-base outline-[var(--accent)]"
            maxLength={200} placeholder={instagram ? 'Search Instagram audio' : 'Style, artist or reference track'} />
          <button disabled={busy} className="cockpit-btn-secondary">Search</button>
        </form>
      )}
      {isMatch && <div className="flex items-center gap-3 text-xs">
        {(['instagram', 'epidemic'] as const).map(provider => <button key={provider}
          type="button" className="min-h-8 border-b-2 border-transparent aria-pressed:border-[var(--accent)]"
          aria-pressed={matchInstagram === (provider === 'instagram')} disabled={busy}
          onClick={() => setMatchProvider(provider)}>
          {provider === 'instagram' ? 'Instagram · style + trends' : 'Epidemic · scene search'}
        </button>)}
      </div>}
      {results?.brief && <div>
        <p className="text-sm font-medium">{results.brief.label}</p>
        <p className={muted}>{matchInstagram ? 'Instagram search · ' + results.brief.genre : results.brief.query}</p>
        <button className="mt-1 text-xs text-[var(--accent)]" disabled={busy} onClick={() => switchTab(matchInstagram ? 'music' : 'epidemic', matchInstagram ? results.brief!.genre : results.brief!.query)}>Edit search →</button>
      </div>}
      {instagram && <p className={muted}>{query ? 'Instagram results' : 'Trending on Instagram'} · {tab === 'music' ? 'Music' : 'Original audio'} available to Studio</p>}
      {(epidemic || (tab === 'favorites' && results?.tracks.some(t => t.provider === 'epidemic')) || selection?.provider === 'epidemic') &&
        <p className={muted}>Epidemic Sound · New previews use 100 credits on Free. Search is free.</p>}
      {isMatch && <p className={muted}>Based on the sports and scenes in this edit. No video is uploaded.</p>}
      {(notice || error) && <p role="alert" className="text-sm text-[var(--warn)]">{error || notice}</p>}
      {failure ? (
        <div role="alert" className="rounded-lg border border-[var(--border)] p-3 text-sm">
          <p>{failure}</p>
          {epidemic && library && !library.epidemic && <p className={muted + ' mt-2'}>
            Get a key from the <a className="underline" href="https://developers.epidemicsound.com/" target="_blank" rel="noreferrer">developer portal</a> and
            set <code className="break-all">EPIDEMIC_SOUND_API_KEY</code> on the server.
          </p>}
          <button className="mt-2 text-[var(--accent)]" onClick={() => setReload(n => n + 1)}>Try again</button>
        </div>
      ) : !results ? <p role="status" className={muted}>Finding tracks…</p> : (
        <>
          {!results.tracks.length && !unavailable.length && <p className={muted}>
            {tab === 'favorites' ? 'Star a track to find it here.' : 'No matches. Try another search.'}
          </p>}
          <div className="divide-y divide-[var(--border)]">
            {results.tracks.slice(0, limit).map(t => row(t))}
            {unavailable.map(t => <div key={keyFor(t)} className={muted + ' flex justify-between py-3'}>
              <span>{t.provider === 'epidemic' ? 'Epidemic' : 'Instagram'} track unavailable</span>
              <button disabled={!canEdit} onClick={() => void favorite(t, false)}>Unfavorite</button>
            </div>)}
          </div>
          {results.tracks.length > limit && <button className="cockpit-btn-secondary w-full" onClick={() => setLimit(limit + 10)}>Show more</button>}
          {tab === 'favorites' && <div className="flex justify-between text-sm">
            <button disabled={page === 0} className="disabled:invisible" onClick={() => setPage(page - 1)}>Previous</button>
            <button disabled={(page + 1) * 6 >= favorites.current.length} className="disabled:invisible" onClick={() => setPage(page + 1)}>Next</button>
          </div>}
        </>
      )}
    </section>
  );
}
