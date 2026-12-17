'use client';

import { useEffect, useRef, useState, type RefObject } from 'react';
import { comparisonRefs } from '@/lib/music/comparison-refs';
import type { MusicTrack } from '@/lib/music/types';
import type { WeeklyReel } from '@/lib/weekly-reels';
import { errorText, keyFor, reference, request, type TrackRef } from './client';
import { ReelSoundtrack } from './ReelSoundtrack';
import { BeatEditor, cueTime } from './BeatEditor';
import { useAudition } from './useAudition';

type Props = {
  reel?: WeeklyReel;
  video?: RefObject<HTMLVideoElement | null>;
  onPublished?: () => void;
  onBusy?: (busy: boolean) => void;
};
type Tab = 'compare' | 'music' | 'original_sound' | 'epidemic' | 'match' | 'favorites';
type Library = { favorites: TrackRef[]; selection: (TrackRef & {cueMs?: number | null}) | null; owner: boolean; epidemic: boolean };
type Brief = { query: string; label: string; genre: string };
type Search = { tracks: MusicTrack[]; provider?: string; brief?: Brief };
type Comparison = { brief: Brief } & Record<MusicTrack['provider'], { tracks: MusicTrack[]; error?: string }>;
const muted = 'text-xs text-[var(--muted)]';
const tabs = [
  ['compare', 'For this Reel'], ['music', 'Trending'], ['original_sound', 'Original sounds'],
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
  const [editor, setEditor] = useState<'edit' | 'trial'>();
  const cueMs = library?.selection?.cueMs;
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState('');
  const [tab, setTab] = useState<Tab>(reel ? 'compare' : 'music');
  const [input, setInput] = useState('');
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(0);
  const [reload, setReload] = useState(0);
  const [limit, setLimit] = useState(reel ? 3 : 10);
  const [results, setResults] = useState<Search>();
  const [comparison, setComparison] = useState<Comparison>();
  const [failure, setFailure] = useState('');
  const [unavailable, setUnavailable] = useState<TrackRef[]>([]);
  const favorites = useRef<TrackRef[]>([]);
  const { player, audition, error, stop } = useAudition(video, reel?.duration_seconds);
  const id = reel?.id;
  const attempts = reel?.attempts;
  const comparing = tab === 'compare';
  const isMatch = tab === 'match';
  const epidemic = tab === 'epidemic';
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
          const search = new URLSearchParams(window.location.search);
          if (selected?.provider === 'instagram' && selected.previewUrl && search.get('sync') === '1' &&
              search.get('v') === String(attempts)) {
            stop();
            video?.current?.pause();
            setEditor('trial');
          }
          if (!selected) setNotice('The saved track is unavailable. You can pick another.');
        }
        setLibrary(data);
      } catch (e) {
        if (!signal.aborted) setNotice('Couldn’t load your saved music. ' + errorText(e));
      }
    }
    void init();
    return () => controller.abort();
  }, [id, attempts, stop, video]);

  const savedReady = tab !== 'favorites' || !!library;
  useEffect(() => {
    if (!savedReady) return;
    const controller = new AbortController();
    const signal = controller.signal;
    setResults(undefined);
    setComparison(undefined);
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
      try {
        if (tab === 'compare') {
          const data = await request<Comparison>({
            action: 'compare', instagramOnly: true, reel: { id, attempts }, refs: comparisonRefs(window.location.search, attempts!),
          }, undefined, signal);
          if (!signal.aborted) setComparison(data);
          return;
        }
        const body = tab === 'match' ? { action: 'match', reel: {id, attempts}, source: 'instagram' } : { action: 'search', source: tab, query };
        const data = await request<Search>(body, undefined, signal);
        if (!signal.aborted) setResults(data);
      } catch (e) {
        if (!signal.aborted) setFailure(errorText(e));
      }
    }
    void load();
    return () => controller.abort();
  }, [id, attempts, tab, page, query, reload, stop, savedReady]);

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
    stop();
    video?.current?.pause();
    setSaving(true);
    setNotice('');
    try {
      const pick = track && reference(track);
      const updated = await request<{track: MusicTrack | null}>({ action: 'select', track: pick, reel: {id, attempts} });
      setSelection(updated.track);
      setLibrary({ ...library, selection: pick });
      if (updated.track?.provider === 'instagram' && updated.track.previewUrl) setEditor('edit');
    } catch (e) { setNotice(errorText(e)); }
    finally { setSaving(false); }
  }

  function row(track: MusicTrack, pinned = false) {
    const key = keyFor(track);
    const saved = library?.favorites.some(t => keyFor(t) === key);
    const selected = keyFor(selection) === key;
    const phase = player?.key === key ? player.phase : undefined;
    const preview = track.previewUrl || track.provider === 'epidemic';
    const control = phase === 'playing' ? 'Stop' : phase === 'preparing' ? 'Cancel' : 'Play';
    return (
      <div key={key} className="flex min-w-0 items-center gap-1.5 py-1.5">
        <div className="min-w-0 flex-1">
          <button type="button" disabled={busy || !preview} onClick={() => void audition(track)}
            aria-label={(preview ? control : 'No preview for') + ' ' + track.title + ' by ' + track.artist}
            className="group flex w-full items-center gap-2 rounded-lg text-left focus-visible:outline-[var(--accent)]">
            <span className={'relative grid size-11 shrink-0 place-items-center overflow-hidden rounded-lg ' +
              (phase ? 'bg-[var(--accent)] text-black' : 'bg-[var(--border)] text-white group-hover:ring-1 group-hover:ring-[var(--accent)]')}>
              {track.cover && !phase && <img alt="" loading="lazy" referrerPolicy="no-referrer" src={track.cover}
                className="absolute inset-0 size-full object-cover opacity-40" onError={e => { e.currentTarget.hidden = true; }} />}
              <span aria-hidden className="relative text-center text-[10px] font-semibold leading-tight">
                <span className="block text-sm">{phase === 'preparing' ? '…' : phase === 'playing' ? '■' : preview ? '▶' : '♫'}</span>
                {preview && control}
              </span>
            </span>
            <span className="min-w-0">
              <span className={'line-clamp-2 break-words text-sm font-medium ' + (phase ? 'text-[var(--accent)]' : '')} title={track.title}>{track.title}</span>
              <span className={muted + ' block truncate'} title={byline(track)}>{byline(track)}</span>
              {phase === 'play' && <span role="status" className={muted}>Tap Play again to start</span>}
              {!preview && <span className={muted}>No Studio preview</span>}
            </span>
          </button>
          {!preview && !comparing && track.openUrl && (
            <a className={muted + ' ml-[52px] underline underline-offset-2'} href={track.openUrl} target="_blank" rel="noreferrer">
              Open in Instagram ↗
            </a>
          )}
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

  function suggestions({ instagram: { tracks, error } }: Comparison) {
    const choices = tracks.filter(t => t.previewUrl).slice(0, 3);
    return (
      <section aria-label="Instagram" className="space-y-1">
        <h3 className="text-sm font-semibold">Instagram · Style + trends</h3>
        {error && <p className={muted} role="status">{error}</p>}
        {!error && choices.length < 3 && (
          <p className={muted}>Only tracks with a Studio preview appear here. Instagram limits playback for some titles.</p>
        )}
        <div className="divide-y divide-[var(--border)]">{choices.map(t => row(t))}</div>
      </section>
    );
  }

  const controls = reel && library && onPublished && (
    <ReelSoundtrack key={keyFor(selection)} reel={reel} selected={selection} owner={library.owner} onClose={stop}
      onPublishing={value => { setBusy(value); onBusy?.(value); }} onPublished={onPublished} />
  );
  return (
    <section aria-label="Music selection" className="min-w-0 space-y-3">
      {reel && library && onPublished && (!comparing || selection) && (
        <div className="mb-4 border-b border-[var(--border)] pb-4">
          {selection ? <>
            <p className={muted}>Saved for week {reel.week_number} · {selection.provider === 'instagram' ? 'Instagram' : 'Epidemic Sound'}</p>
            {row(selection, true)}
          </> : <p className={muted + ' mb-2'}>Play a track over the muted Reel. Select saves your choice for this edit.</p>}
          {selection?.provider === 'instagram' && selection.previewUrl && (
            <button type="button" className="cockpit-btn-primary mb-2 min-h-11 w-full" disabled={!canEdit}
              onClick={() => { stop(); video?.current?.pause(); setEditor('edit'); }}>
              {cueMs != null ? 'Preview saved edit · ' + cueTime(cueMs) : 'Choose passage & sync cuts'}
            </button>
          )}
          {cueMs != null ? <p className={muted}>Open the saved edit to download your synced video and finish in Instagram.</p>
            : selection?.provider === 'instagram' && selection.previewUrl ?
              <details className="text-xs text-[var(--muted)]">
                <summary className="cursor-pointer py-2">Original cuts · Let Instagram choose the excerpt</summary>
                {controls}
              </details> : controls}
        </div>
      )}
      {editor && reel && selection?.provider === 'instagram' && library &&
        <BeatEditor reel={reel} track={selection} trial={editor === 'trial'} savedCue={cueMs}
          onClose={() => setEditor(undefined)} onSave={cue => setLibrary({ ...library, selection: { ...reference(selection), cueMs: cue } })} />}
      <div className="flex flex-wrap gap-1.5" aria-label="Catalogues">
        {tabs.map(([value, name]) => (reel ? value !== 'epidemic' : (value !== 'match' && value !== 'compare')) && (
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
      {results?.brief && <div>
        <p className="text-sm font-medium">{results.brief.label}</p>
        <p className={muted}>{'Instagram search · ' + results.brief.genre}</p>
        <button className="mt-1 text-xs text-[var(--accent)]" disabled={busy} onClick={() => switchTab('music', results.brief!.genre)}>Edit search →</button>
      </div>}
      {instagram && <p className={muted}>{query ? 'Instagram results' : 'Trending on Instagram'} · {tab === 'music' ? 'Music' : 'Original audio'} available to Studio</p>}
      {!comparing && (epidemic || (tab === 'favorites' && results?.tracks.some(t => t.provider === 'epidemic')) || selection?.provider === 'epidemic') &&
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
      ) : comparing && comparison ? (
        <>
          <div>
            <p className="text-sm font-medium text-[var(--accent)]">{comparison.brief.label}</p>
            <p className={muted + ' leading-relaxed'}>Play a track over the original cuts. Select saves it and opens the beat editor.</p>
          </div>
          {suggestions(comparison)}
          {comparison.instagram.error && (
            <button type="button" className="cockpit-btn-secondary" disabled={busy} onClick={() => setReload(n => n + 1)}>Retry suggestions</button>
          )}
        </>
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
      {comparing && !selection && controls}
    </section>
  );
}
