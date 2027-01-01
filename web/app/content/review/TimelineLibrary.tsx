'use client';

import { useEffect, useRef, useState } from 'react';
import { TIMELINE_FPS, type TimelineSource } from '@fr94/reel-timeline';
import { assetImageStillUrl, assetVideoPosterUrl } from '@/lib/asset-media-urls';
import type { PlaybackAssets } from '@/lib/timeline-playback';
import { ReviewVideo } from './ReviewVideo';
import styles from './TimelineLibrary.module.css';

type Props = {
  candidateId: string;
  mode: 'replace' | 'insert' | 'audio' | 'graphic' | 'video';
  onPick: (source: TimelineSource, previews?: PlaybackAssets) => void;
  onClose: () => void;
  offline?: boolean;
};
type Item = TimelineSource & { description?: string; preview?: string; poster?: string };
type Results = { items: Item[]; next_offset: number | null; assets?: PlaybackAssets };
type Kind = TimelineSource['kind'];

const duration = (item: Item) => item.kind === 'image' ? 'Photo' : (item.sourceFrames / TIMELINE_FPS).toFixed(1) + 's';
const thumbnail = (item: Item) => item.kind === 'video' ? assetVideoPosterUrl(item.assetId) : assetImageStillUrl(item.assetId);
const label = { replace: 'Replace shot', insert: 'Insert shot', audio: 'Add audio', graphic: 'Add graphic', video: 'Add video layer' };

async function request<T>(url: string, init: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  const data = await res.json().catch(() => null);
  if (!res.ok || !data) {
    throw new Error(data?.error || (res.status === 413 ? 'This file is too large.' : 'Could not load media.'));
  }
  return data;
}

function LibraryResults({ url, type, query, preview }: {
  url: string; type: Kind; query: string; preview: (item: Item) => void;
}) {
  const [offset, setOffset] = useState(0);
  const [retry, setRetry] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [page, setPage] = useState<Results>({ items: [], next_offset: null });
  useEffect(() => {
    const cancel = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const params = new URLSearchParams({ q: query, type, offset: String(offset), previews: '1' });
        const result = await request<Results>(url + '?' + params, { signal: cancel.signal, cache: 'no-store' });
        if (cancel.signal.aborted) return;
        setPage(prev => {
          const seen = new Set(prev.items.map(item => item.assetId));
          const added = result.items.filter(item => item.kind === type && !seen.has(item.assetId)).map(item => ({
            ...item, preview:result.assets?.media[item.assetId], poster:result.assets?.posters[item.assetId],
          }));
          return { items: prev.items.concat(added), next_offset: result.next_offset };
        });
      } catch (e) {
        if (!cancel.signal.aborted) setError(e instanceof Error ? e.message : 'Could not search assets.');
      } finally {
        if (!cancel.signal.aborted) setLoading(false);
      }
    }, query && !offset ? 250 : 0);
    return () => { window.clearTimeout(timer); cancel.abort(); };
  }, [url, type, query, offset, retry]);

  return (
    <div className={styles.results} aria-busy={loading}>
      <div className={styles.grid} data-audio={type === 'audio'}>
        {page.items.map(item => (
          <button type="button" className={styles.card} key={item.assetId}
            title={item.description || item.name} aria-label={'Preview ' + item.name}
            onClick={() => preview(item)}>
            {item.kind === 'audio' ? (
              <span className={styles.note} aria-hidden="true">♫</span>
            ) : (
              <span className={styles.still}>
                <span aria-hidden="true">Preview</span>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img alt="" src={item.poster || thumbnail(item)} loading="lazy" decoding="async" onError={e => {
                  if (item.poster && e.currentTarget.getAttribute('src') === item.poster) e.currentTarget.src = thumbnail(item);
                  else e.currentTarget.hidden = true;
                }} />
                <small>{duration(item)}</small>
              </span>
            )}
            <span className={styles.name}>{item.name}</span>
            {item.kind === 'audio' && <small>{duration(item)}</small>}
          </button>
        ))}
      </div>
      {loading ? <p role="status">Loading media…</p>
        : error ? <><p role="alert">{error}</p>
          <button className={styles.secondary} type="button" onClick={() => {
            setError(''); setLoading(true); setRetry(n => n + 1);
          }}>Try again</button></>
        : page.next_offset != null ? <button className={styles.secondary} type="button"
          onClick={() => { setLoading(true); setOffset(page.next_offset!); }}>Load more</button>
        : !page.items.length && <p role="status">{query ? 'No matches. Try a different search.' :
          type === 'audio' ? 'Upload a soundtrack to get started.' : 'No matching assets.'}</p>}
    </div>
  );
}

function Audition({ item, mode, onPick, back }: {
  item: Item; mode: Props['mode']; onPick: Props['onPick']; back: () => void;
}) {
  const [failed, setFailed] = useState(false);
  const [preview, setPreview] = useState(item.preview);
  const src = preview || '/api/content-assets/' + encodeURIComponent(item.assetId) + '/preview';
  const fail = () => preview ? setPreview(undefined) : setFailed(true);
  return (
    <div className={styles.audition}>
      <div className={styles.details}>
        <div className={styles.player}>
          {failed ? <p role="alert">This browser couldn’t preview the file.</p>
            : item.kind === 'audio' ? <audio controls src={src} preload="metadata" onError={fail} />
            : item.kind === 'video' ? <ReviewVideo muted preload="metadata" src={src}
              poster={item.poster || thumbnail(item)} onError={fail} aria-label={item.name} />
            // eslint-disable-next-line @next/next/no-img-element
            : <img alt={item.name} src={src} onError={fail} />}
        </div>
        <p className={styles.filename}>{item.name}</p>
        <p>{[duration(item), item.mimeType].filter(Boolean).join(' · ')}</p>
        {item.description && <p>{item.description}</p>}
      </div>
      <div className={styles.actions}>
        <button type="button" className={styles.secondary} onClick={back}>Back</button>
        <button type="button" className={styles.primary} onClick={() => {
          const { assetId, name, kind, sourceFrames } = item;
          // Keep the temporary signatures separate from all editable media.
          onPick({ assetId, name, kind, sourceFrames, mimeType:item.mimeType }, {
            media:preview ? { [assetId]:preview } : {},
            posters:item.poster ? { [assetId]:item.poster } : {},
          });
        }}>{label[mode]}</button>
      </div>
    </div>
  );
}

export function TimelineLibrary(props: Props) {
  return <Picker key={props.candidateId + props.mode} {...props} />;
}

function Picker({ candidateId, mode, onPick, onClose, offline }: Props) {
  const audio = mode === 'audio';
  const graphic = mode === 'graphic';
  const [type, setType] = useState<Kind>(audio ? 'audio' : graphic ? 'image' : 'video');
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<Item | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const file = useRef<HTMLInputElement>(null);
  const url = '/api/content-review/candidates/' + encodeURIComponent(candidateId) + '/timeline/assets';
  const accept = audio ? '.mp3,.m4a,.wav' : graphic ? '.jpg,.jpeg,.png' : mode==='video' ? '.mp4,.mov,.webm' : '.mp4,.mov,.webm,.jpg,.jpeg,.png';

  async function upload(f: File) {
    setError('');
    if (!f.size || !accept.split(',').some(ext => f.name.toLowerCase().endsWith(ext))) {
      setError('Choose a supported file (' + accept.replaceAll(',', ', ') + ').');
      return;
    }
    if (!offline && f.size > 4 * 1024 * 1024) return setError('Choose audio up to 4 MiB.');
    setBusy(true);
    const body = new FormData();
    body.append('file', f);
    try {
      const { item } = await request<{ item: Item }>(url, { method: 'POST', body });
      if (!item || (item.kind === 'audio') !== audio || (graphic && item.kind !== 'image')) throw new Error('Unsupported asset type.');
      setSelected(item);
      setType(item.kind);
      setQuery('');
      setRevision(n => n + 1);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not upload this file.');
    } finally { setBusy(false); }
  }

  return (
    <section className={styles.library} aria-label="Media library">
      <header className={styles.header}>
        <h3>{label[mode]}</h3>
        <button type="button" aria-label="Close media library" onClick={onClose}>×</button>
      </header>
      {selected && <Audition key={selected.assetId} item={selected} mode={mode} onPick={onPick} back={() => setSelected(null)} />}
      <div className={styles.browse} hidden={!!selected}>
        <div className={styles.filters}>
          <input type="search" aria-label="Search media" placeholder={audio ? 'Search audio' : 'Search by name, scene or place'}
            value={query} maxLength={100} onChange={e => setQuery(e.target.value)} />
          {!audio && !graphic && mode!=='video' && <div className={styles.kinds}>
            {(['video', 'image'] as const).map(kind => <button key={kind} type="button"
              onClick={() => setType(kind)} aria-pressed={type === kind}>{kind === 'video' ? 'Videos' : 'Photos'}</button>)}
          </div>}
        </div>
        <LibraryResults key={JSON.stringify([type, query.trim(), revision])} url={url} type={type}
          query={query.trim()} preview={item => { if (!busy) { setError(''); setSelected(item); } }} />
        {(audio || offline) && <div className={styles.upload}>
          <input ref={file} type="file" accept={accept} hidden onChange={e => {
            const f = e.target.files?.[0];
            e.target.value = '';
            if (f) void upload(f);
          }} />
          {error && <p role="alert">{error}</p>}
          <button type="button" className={styles.secondary} disabled={busy} onClick={() => file.current?.click()}>
            {busy ? 'Uploading…' : audio ? 'Upload audio' : 'Import from device'}
          </button>
          <small>{audio ? 'MP3, M4A, WAV' + (offline ? '' : ' · up to 4 MiB') : graphic ? 'JPG, PNG' : mode==='video'?'MP4, MOV, WebM':'MP4, MOV, WebM, JPG, PNG'}</small>
        </div>}
      </div>
    </section>
  );
}
