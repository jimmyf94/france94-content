'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { BeatPreview } from '@/lib/music/beat-edit';
import type { MusicTrack } from '@/lib/music/types';
import type { WeeklyReel } from '@/lib/weekly-reels';
import { BeatPlayer } from './BeatPlayer';
import { errorText, reference, request } from './client';

type Props = {
  reel: WeeklyReel; track: MusicTrack; savedCue?: number | null; trial: boolean;
  onClose: () => void; onSave: (ms: number) => void;
};
const small = 'text-xs leading-relaxed text-[var(--muted)]';
export function cueTime(ms: number) {
  const ticks = Math.round(ms / 10);
  return Math.floor(ticks / 6000) + ':' + ((ticks % 6000) / 100).toFixed(2).padStart(5, '0');
}

export function BeatEditor({ reel, track, savedCue, trial, onClose, onSave }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const audio = useRef<HTMLAudioElement>(null);
  const abort = useRef<AbortController | null>(null);
  const initial = useRef({ cue: savedCue ?? undefined, render: trial || savedCue != null });
  const [data, setData] = useState<BeatPreview>();
  const [cue, setCue] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const { id, attempts } = reel;
  const audioId = track.id;
  const render = useCallback(async (action: 'analyze' | 'render', cueMs?: number) => {
    abort.current?.abort();
    const controller = new AbortController();
    abort.current = controller;
    audio.current?.pause();
    setBusy(action);
    setError('');
    try {
      const result = await request<BeatPreview>({ action, attempts, audioId, cueMs },
        '/api/content-review/weekly-reels/' + id + '/beat-edit', controller.signal);
      if (controller.signal.aborted) return;
      setData(result);
      setCue(result.cueMs);
      dialog.current?.scrollTo(0, 0);
    } catch (e) {
      if (!controller.signal.aborted) setError(errorText(e));
    } finally { if (!controller.signal.aborted) setBusy(''); }
  }, [attempts, id, audioId]);

  useEffect(() => {
    const modal = dialog.current!;
    const previous = document.body.style.overflow;
    modal.showModal();
    document.body.style.overflow = 'hidden';
    void render(initial.current.render ? 'render' : 'analyze', initial.current.cue);
    return () => {
      abort.current?.abort();
      document.body.style.overflow = previous;
      modal.close();
    };
  }, [render]);

  function move(value: number) {
    audio.current?.pause();
    setPlaying(false);
    setCopied(false);
    setError('');
    setCue(Math.max(0, Math.min(data!.maxMs, Math.round(value))));
  }
  async function listen() {
    const player = audio.current;
    if (!player) return;
    if (!player.paused) { player.pause(); return; }
    setError('');
    try {
      player.currentTime = cue / 1000;
      await player.play();
    } catch { setError('Couldn’t play the passage. Refresh the preview and try again.'); }
  }
  async function save() {
    setError('');
    setBusy('save');
    try {
      await request({ action: 'select', track: reference(track), reel: {id, attempts}, cueMs: cue });
      onSave(cue);
    } catch (e) { setError(errorText(e)); }
    finally { setBusy(''); }
  }
  const timed = data && data.cueMs === cue && data.videoUrl && data.downloadUrl ? data : null;
  const trackLabel = track.title + ' · ' + track.artist;
  const windowLabel = cueTime(cue) + ' – ' + cueTime(cue + (data?.duration ?? 0) * 1000);

  return (
    <dialog ref={dialog} aria-labelledby="sync-title" onCancel={e => { e.preventDefault(); if (busy !== 'save') onClose(); }}
      className="m-auto max-h-[95dvh] w-[min(96vw,31rem)] max-w-none overscroll-contain rounded-2xl border border-[var(--border)] bg-[var(--bg)] p-0 text-[var(--text)] shadow-2xl backdrop:bg-black/80">
      <header className="sticky top-0 z-10 flex items-center justify-between gap-2 border-b border-[var(--border)] bg-[var(--bg)] px-4 py-2">
        <div className="min-w-0">
          <h2 id="sync-title" className="text-sm font-semibold">Week {reel.week_number} · Beat sync</h2>
          <p className={small + ' truncate'} title={trackLabel}>{trackLabel}</p>
        </div>
        <button type="button" className="min-h-10 px-2 text-sm" disabled={busy === 'save'} onClick={onClose}>Close</button>
      </header>
      <div className="space-y-3 p-4">
        {busy && busy !== 'save' && <p role="status" className="animate-pulse py-5 text-center text-sm">
          {busy === 'analyze' ? 'Finding the beat…' : 'Syncing cuts and preparing your preview…'}</p>}
        {timed && busy !== 'render' &&
          <BeatPlayer videoUrl={timed.videoUrl!} audioUrl={timed.audioUrl} start={cue / 1000} duration={timed.duration} />}
        {data && <>
          <fieldset disabled={!!busy} className="min-w-0 space-y-2 disabled:opacity-60">
            <div className="flex items-center justify-between gap-2">
              <strong className="text-sm tabular-nums text-[var(--accent)]">{windowLabel}</strong>
              <span className={small}>{data.bpm.toFixed(1)} BPM · {data.duration.toFixed(2)}s</span>
            </div>
            <div className="relative h-16 overflow-hidden rounded-lg bg-[var(--surface-2)]">
              <svg viewBox="0 0 300 64" preserveAspectRatio="none" aria-hidden className="absolute inset-0 size-full text-[var(--muted)] opacity-80">
                <path d={data.waveform.map((n,i) => 'M' + (i + .5) + ' ' + (32 - n*29) + 'v' + (58*n)).join('')} stroke="currentColor" strokeWidth=".8" />
              </svg>
              <div className="pointer-events-none absolute inset-y-0 rounded-sm border-2 border-[var(--accent)] bg-[var(--accent-muted)]"
                style={{ left: cue / (data.trackSeconds * 10) + '%', width: data.duration * 100 / data.trackSeconds + '%' }} />
              <input aria-label="Passage start" aria-valuetext={cueTime(cue)} className="absolute inset-0 h-full w-full cursor-ew-resize touch-none opacity-0 focus-visible:opacity-60"
                type="range" min={0} max={data.maxMs} step={1} value={cue} onChange={e => move(e.currentTarget.valueAsNumber)} />
            </div>
            <div className="flex flex-wrap items-center justify-between gap-1 text-xs">
              <button type="button" className="min-h-10 px-2" onClick={() => move(cue - 100)}>−0.1s</button>
              <button type="button" className="min-h-10 px-2 text-[var(--accent)]" onClick={() => move(data.suggestedMs)}>Suggested</button>
              <button type="button" className="min-h-10 px-2" onClick={() => move(cue + 100)}>+0.1s</button>
              <input aria-label="Start in seconds" className="w-24 rounded-md border border-[var(--border)] bg-[var(--surface)] p-1.5 text-base tabular-nums"
                type="number" step=".001" min="0" max={data.maxMs / 1000} key={cue} defaultValue={cue / 1000}
                onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); }}
                onBlur={e => {
                  const input = e.currentTarget;
                  if (Number.isFinite(input.valueAsNumber)) move(input.valueAsNumber * 1000);
                  input.value = String(cue / 1000);
                }} />
            </div>
            {data.confidence < .25 && <p className={small}>Weak pulse detected. Check the timing by ear.</p>}
            {!timed && <>
              <audio ref={audio} preload="metadata" src={data.audioUrl}
                onPlaying={() => setPlaying(true)} onPause={() => setPlaying(false)}
                onTimeUpdate={e => { if (e.currentTarget.currentTime >= cue / 1000 + data.duration) e.currentTarget.pause(); }} />
              <p className={small}>Drag to choose a passage or enter the start in seconds. Studio will move the cuts to the beat.</p>
              <div className="grid grid-cols-2 gap-2">
                <button type="button" className="cockpit-btn-secondary min-h-11" onClick={() => void listen()}>{playing ? 'Pause' : 'Listen'}</button>
                <button type="button" className="cockpit-btn-primary min-h-11" onClick={() => void render('render', cue)}>Sync &amp; preview</button>
              </div>
            </>}
          </fieldset>
          {timed && busy !== 'render' && <div className="space-y-2">
            <p className={small}>{timed.moved} of {timed.cuts} cuts moved · Original Reel preserved</p>
            <div className="grid grid-cols-2 gap-2">
              <button type="button" className="cockpit-btn-secondary min-h-11" disabled={!!busy || savedCue === cue} onClick={() => void save()}>
                {savedCue === cue ? '✓ Edit saved' : busy === 'save' ? 'Saving…' : 'Save edit'}
              </button>
              <a className="cockpit-btn-primary inline-flex min-h-11 items-center justify-center" href={timed.downloadUrl}
                download={timed.filename} referrerPolicy="no-referrer">Get silent MP4</a>
            </div>
            <p className={small}>To keep this timing, import the synced MP4 into Instagram and add the song at {cueTime(cue)}.
              Match the sound by ear if Instagram shows a different part of the track. Studio can’t set the excerpt on a direct post.</p>
            <div className="flex items-center justify-between gap-2 text-xs text-[var(--accent)]">
              <button type="button" className="min-h-10" onClick={async () => {
                try { await navigator.clipboard.writeText(trackLabel + ' · ' + windowLabel); setCopied(true); }
                catch { setError('Copy the title and cue from the preview above.'); }
              }}>{copied ? 'Copied' : 'Copy song & cue'}</button>
              {timed.openUrl && <a target="_blank" rel="noreferrer" href={timed.openUrl}>Instagram audio ↗</a>}
              <button type="button" disabled={!!busy} onClick={() => void render('render', cue)}>Refresh</button>
            </div>
          </div>}
        </>}
        {error && <p className="text-sm text-[var(--warn)]" role="alert">{error}</p>}
        {!busy && !data && <button className="cockpit-btn-secondary" onClick={() => void render('analyze')}>Try a new passage</button>}
      </div>
    </dialog>
  );
}
