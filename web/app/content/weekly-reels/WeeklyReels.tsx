'use client';

import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';

import { MusicPanel } from '../music/MusicPanel';

import { reelFilename, type WeeklyReel } from '@/lib/weekly-reels';

const endpoint = '/api/content-review/weekly-reels';
const queue = '/content/weekly-reels';
const labels = { ready: 'To review', shared: 'Marked as posted', dismissed: 'Dismissed' };
const dates = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

function range(item: WeeklyReel) {
  return dates.formatRange(new Date(item.week_start), new Date(item.week_end));
}

function summary(item: WeeklyReel) {
  const seconds = Math.round(item.duration_seconds);
  const duration = Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
  if (!item.photo_count) {
    return `${item.video_count} source video${item.video_count === 1 ? '' : 's'} · ${duration}`;
  }
  const sources = [
    item.video_count && `${item.video_count} video${item.video_count === 1 ? '' : 's'}`,
    `${item.photo_count} photo${item.photo_count === 1 ? '' : 's'}`,
  ].filter(Boolean).join(', ');
  return `${sources} · ${duration}`;
}

function Weeks({ items }: { items: WeeklyReel[] }) {
  const ready = items.filter(item => item.status === 'ready');
  const history = items.filter(item => item.status !== 'ready');
  return (
    <>
      <div className="mb-5 flex items-center justify-between gap-3">
        <h1 className="text-xl font-semibold">Weekly Reels</h1>
        <span className="text-sm text-[var(--muted)]">{ready.length} to review</span>
      </div>
      {ready.length ? (
        <p className="mb-2 text-sm text-[var(--muted)]">
          New Reels use only original video clips recorded that week. Studio cuts them to music,
          mutes camera audio and layers the weekly recap over the footage.
        </p>
      ) : (
        <p className="rounded-xl border border-[var(--border)] p-5 text-sm text-[var(--muted)]">
          No Reels waiting. Studio needs eligible videos recorded that week and a weekly recap animation.
        </p>
      )}
      {[ready, history].map((group, index) => group.length > 0 && (
        <section key={index}>
          {index === 1 && <h2 className="mt-8 border-b border-[var(--border)] pb-2 text-sm text-[var(--muted)]">History</h2>}
          <ul className="divide-y divide-[var(--border)]">
            {group.map(item => (
              <li key={item.id}>
                <Link href={queue + '/' + item.id} className="group flex items-center gap-4 py-4">
                  <span className="text-2xl font-bold italic tracking-tight text-[var(--accent)] tabular-nums">S{String(item.week_number).padStart(2, '0')}</span>
                  <div className="min-w-0 flex-1">
                    <p className="font-medium group-hover:text-[var(--accent)]">{range(item)}</p>
                    <p className="mt-0.5 text-sm text-[var(--muted)]">{summary(item)}{index === 1 && ' · ' + labels[item.status]}</p>
                  </div>
                  <span className="text-lg text-[var(--muted)] group-hover:text-[var(--accent)]" aria-hidden>→</span>
                </Link>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </>
  );
}

function Review({ draft, compare }: { draft: WeeklyReel; compare: boolean }) {
  const [item, setItem] = useState(draft);
  const video = useRef<HTMLVideoElement>(null);
  const [music, setMusic] = useState(compare && draft.status === 'ready');
  const [busy, setBusy] = useState(false);
  const [posted, setPosted] = useState(!!draft.postedWithAudio);
  const [media, setMedia] = useState<{ url: string; file?: File } | null>(null);
  const [previewFailed, setPreviewFailed] = useState(false);
  const [shareFailed, setShareFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState(false);
  const url = endpoint + '/' + item.id;
  const preview = url + '/media?v=' + item.attempts;
  const filename = reelFilename(item);

  useEffect(() => {
    // Preload the file so iOS can open its share sheet directly from the tap.
    if (!navigator.share || !navigator.canShare) {
      setMedia({ url: preview });
      return;
    }
    const controller = new AbortController();
    let local: string | undefined;
    async function prepare() {
      try {
        const res = await fetch(preview, { cache: 'no-store', signal: controller.signal });
        if (!res.ok) throw new Error();
        const blob = await res.blob();
        if (controller.signal.aborted) return;
        if (!blob.size || blob.type.split(';')[0] !== 'video/mp4') throw new Error();
        const file = new File([blob], filename, { type: 'video/mp4' });
        const supported = navigator.canShare({ files: [file] });
        local = URL.createObjectURL(file);
        setMedia({ url: local, file: supported ? file : undefined });
      } catch {
        if (!controller.signal.aborted) setMedia({ url: preview });
      }
    }
    void prepare();
    return () => {
      controller.abort();
      if (local) URL.revokeObjectURL(local);
    };
  }, [preview, filename]);

  async function regenerate() {
    if (busy || saving || !window.confirm('Replace this private cut with a new edit? You’ll need to choose music again.')) return;
    setSaving(true);
    setSaveError(false);
    video.current?.pause();
    try {
      const result = await fetch(url, {method:'POST', headers:{'Content-Type':'application/json'},
        body: JSON.stringify({action:'regenerate', attempts:item.attempts})});
      if (result.status !== 202) throw new Error();
      window.location.reload();
    } catch { setSaving(false); setSaveError(true); }
  }

  async function share() {
    if (!media?.file) return;
    setShareFailed(false);
    try {
      await navigator.share({ files: [media.file] });
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'AbortError')) setShareFailed(true);
    }
  }

  async function save(status: WeeklyReel['status']) {
    if (saving) return;
    if (status === 'shared' && !window.confirm('Already posted this Reel? This only updates Studio.')) return;
    setSaving(true);
    setSaveError(false);
    try {
      const res = await fetch(url, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status, attempts: item.attempts }),
      });
      if (!res.ok) throw new Error();
      const { item: updated } = await res.json();
      setItem(updated);
    } catch {
      setSaveError(true);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className={'grid gap-4 md:grid-cols-2 md:gap-8 ' + (music ? 'items-start' : 'items-center')}>
      <div className={music ? 'sticky top-0 z-10 bg-[var(--bg)] pb-1 md:top-4' : ''}>
        <div className={'mx-auto grid aspect-[9/16] place-items-center overflow-hidden rounded-xl border border-[var(--border)] bg-black md:w-[min(100%,38dvh)] ' + (music ? 'w-[min(100%,18dvh)]' : 'w-[min(100%,26dvh)]')}>
          {previewFailed ? (
            <p role="alert" className="p-3 text-center text-sm">Preview unavailable. <Reload /></p>
          ) : !media ? (
            <p role="status" className="animate-pulse text-sm text-[var(--muted)]">Preparing Reel…</p>
          ) : (
            <video ref={video} className="h-full w-full object-contain" controls playsInline preload="auto" src={media.url}
              aria-label={'Weekly Reel for ' + range(item)} onError={() => setPreviewFailed(true)} />
          )}
        </div>
      </div>
      <section className="min-w-0">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h1 className="text-xl font-semibold tracking-tight">Week {item.week_number}</h1>
          <span role="status" className="cockpit-pill">{saving ? 'Saving…' : labels[item.status]}</span>
        </div>
        <p className="mt-1 text-sm">{range(item)}</p>
        <p className="mt-0.5 text-sm text-[var(--muted)]">{summary(item)}</p>
        {item.status === 'ready' && (
          <button type="button" aria-expanded={music} disabled={busy || saving || !media}
            className="cockpit-btn-secondary my-3 min-h-11 w-full"
            onClick={() => { video.current?.pause(); setMusic(!music); }}>
            {music ? '← Back to original MP4' : '♫  Choose music'}
          </button>
        )}
        {music ? (
          <MusicPanel reel={item} video={video} onBusy={setBusy} onPublished={() => {
            setMusic(false);
            setPosted(true);
            setItem({ ...item, status: 'shared' });
          }} />
        ) : <>
            {posted && <p className="mt-3 text-sm text-[var(--good)]" role="status">Reel posted with Instagram audio. This file keeps the original edit.</p>}
            <div className="mt-2 flex flex-wrap gap-2">
              {media?.file && (
                <button type="button" className="cockpit-btn-primary min-h-11 flex-1" onClick={() => void share()}>Share MP4…</button>
              )}
              <a href={media?.file ? media.url : preview + '&download=1'} download={filename}
                className={`${media?.file ? 'cockpit-btn-secondary' : 'cockpit-btn-primary'} inline-flex min-h-11 flex-1 items-center justify-center whitespace-nowrap`}>
                Download MP4
              </a>
            </div>
            {item.status === 'ready' && <button type="button" className="cockpit-btn-secondary mt-2 min-h-11 w-full"
              disabled={saving || busy} onClick={() => void regenerate()}>Regenerate Reel</button>}
            {shareFailed && <p role="alert" className="mt-2 text-sm text-[var(--warn)]">Sharing failed. Download the MP4 instead.</p>}
            {item.status === 'ready' && (
              <p className="mt-3 text-sm text-[var(--muted)]">
                {item.photo_count > 0
                  ? 'Preview the edit and sound.'
                  : 'Check that the recap stays readable over the footage and the cuts match the beat.'}{' '}
                Open the MP4 in Instagram to post when ready.
              </p>
            )}
            <div className="mt-4 flex items-center justify-between gap-2 border-t border-[var(--border)] pt-3">
              {item.status === 'ready' ? (
                <>
                  <button type="button" className="min-h-11 text-sm text-[var(--muted)] hover:text-white" disabled={saving} onClick={() => void save('dismissed')}>Dismiss</button>
                  <button type="button" className="cockpit-btn-secondary min-h-11" disabled={saving} onClick={() => void save('shared')}>Mark as posted</button>
                </>
              ) : !posted && (
                <button type="button" className="cockpit-btn-secondary min-h-11" disabled={saving} onClick={() => void save('ready')}>Reopen</button>
              )}
            </div>
            {saveError && <p role="alert" className="mt-2 text-sm">Couldn’t update the Reel. <Reload /></p>}
        </>}
      </section>
    </div>
  );
}

function Reload() {
  return <button type="button" className="text-[var(--accent)] underline" onClick={() => window.location.reload()}>Refresh</button>;
}

export function WeeklyReels({ id, compare = false }: { id?: string; compare?: boolean }) {
  const [items, setItems] = useState<WeeklyReel[] | null>(null);
  const [rendering, setRendering] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    let timer: number | undefined;
    async function load() {
      try {
        const res = await fetch(id ? endpoint + '/' + id : endpoint, { cache: 'no-store', signal: controller.signal });
        if (controller.signal.aborted) return;
        if (res.status === 401) {
          window.location.assign('/login?next=' + encodeURIComponent(window.location.pathname + window.location.search));
          return;
        }
        if (res.status === 202 && id) {
          setRendering(true);
          timer = window.setTimeout(load, 15000);
          return;
        }
        if (res.status === 404) return setError('This Reel is no longer available.');
        if (!res.ok) throw new Error();
        const json = await res.json();
        if (!controller.signal.aborted) setItems(id ? [json.item] : json.items);
      } catch {
        if (!controller.signal.aborted) setError('Couldn’t load weekly Reels.');
      }
    }
    void load();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [id]);

  return (
    <main className="scrollbar-thin min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto max-w-3xl px-4 pb-12 pt-3 sm:px-6 sm:pt-6">
        {id && <Link href={queue} className="mb-2 inline-flex min-h-11 items-center gap-2 text-sm text-[var(--muted)] hover:text-white">← Weekly Reels</Link>}
        {error ? (
          <p role="alert" className="text-sm">{error} <Reload /></p>
        ) : !items ? (
          <p role="status" className="text-sm text-[var(--muted)]">{rendering ? 'Studio is cutting a new version. This page will update automatically.' : 'Loading weekly Reels…'}</p>
        ) : id ? <Review draft={items[0]} compare={compare} /> : <Weeks items={items} />}
      </div>
    </main>
  );
}
