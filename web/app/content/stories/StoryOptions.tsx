'use client';

import { useEffect, useRef, useState } from 'react';
import type { StoryDraft } from '@/lib/strava-stories';

type Choice = {
  asset_id: string; selected: boolean; media_type: 'video' | 'image'; preview_id: string | null;
  attempts: number; export_revision: string; duration_seconds: number | null;
  failed: boolean; preparing: boolean;
};

function Alternative({ choice, number, url, busy, onSelect }: {
  choice: Choice; number: number; url: string; busy: boolean; onSelect: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState(false);
  const label = 'Story ' + number;
  const src = url + '?asset=' + choice.asset_id + '&preview=' + choice.preview_id + '&v=' + choice.attempts;
  const video = choice.media_type === 'video';
  const open = () => {
    dialog.current?.showModal();
    void dialog.current?.querySelector('video')?.play().catch(() => undefined);
  };
  return <div className="min-w-0">
    <div className="relative grid aspect-[9/16] place-items-center overflow-hidden rounded-lg border border-[var(--border)] bg-black">
      {choice.preview_id && !error ? (
        <button type="button" className="group relative size-full" onClick={open} aria-label={'Expand ' + label}>
          {video ? <video src={src + '#t=0.1'} playsInline muted preload="metadata"
            className="absolute inset-0 size-full object-contain" onLoadedMetadata={() => setLoaded(true)} onError={() => setError(true)}/>
          : <img alt={label + ' with workout overlay'} src={src} className="absolute inset-0 size-full object-contain"
            onLoad={() => setLoaded(true)} onError={() => setError(true)} />}
          <span className="absolute right-2 top-2 rounded bg-black/70 px-2 py-1 text-xs text-white group-hover:bg-black">
            {video ? '▶ Play' : '⤢ Expand'}
          </span>
        </button>
      ) : <p className="p-2 text-center text-xs text-[var(--muted)]">
        {error || choice.failed ? 'Preview unavailable' : choice.preparing ? 'Rendering…' : 'Ready to render'}
      </p>}
    </div>
    <button className="cockpit-btn-secondary mt-2 min-h-11 w-full" type="button"
      disabled={!loaded || error || busy} onClick={onSelect}>Use {label}</button>
    {choice.preview_id && <dialog ref={dialog} onClose={() => dialog.current?.querySelector('video')?.pause()}
      className="m-auto bg-transparent p-0 text-white backdrop:bg-black/90" aria-label={label + ' preview'}>
      {video ? <video className="max-h-[78dvh] w-full" playsInline controls preload="none" src={src}/>
        : <img src={src} alt={label} className="max-h-[78dvh] object-contain"/>}
      <div className="mt-2 flex justify-between gap-2">
        <button type="button" className="cockpit-btn-secondary min-h-11" onClick={() => dialog.current?.close()}>Close</button>
        <button type="button" className="cockpit-btn-primary min-h-11" disabled={busy || error || !loaded}
          onClick={() => { dialog.current?.close(); onSelect(); }}>Use {label}</button>
      </div>
    </dialog>}
  </div>;
}

export function StoryOptions({ item, onUpdate }: {
  item: StoryDraft;
  onUpdate: (next: StoryDraft) => void;
}) {
  const draft = '/api/content-review/stories/' + item.id;
  const url = draft + '/options';
  const [choices, setChoices] = useState<Choice[]>([]);
  const [reload, retry] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      if (document.hidden) {
        timer = setTimeout(load, 12000);
        return;
      }
      try {
        const result = await fetch(url, { cache: 'no-store', signal: controller.signal });
        if (!result.ok) throw new Error();
        const { options }: {options: Choice[]} = await result.json();
        const current = options.find(c => c.selected);
        if (!current || current.attempts !== item.attempts || current.export_revision !== item.export_revision) throw new Error();
        if (controller.signal.aborted) return;
        setChoices(options);
        if (options.some(c => !c.selected && !c.preview_id && !c.failed && c.preparing)) {
          timer = setTimeout(load, 12000);
        }
      } catch {
        if (!controller.signal.aborted) setError('Cannot load Story options. Refresh this page to try again.');
      }
    }
    void load();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [url, item.attempts, item.export_revision, reload]);

  async function change(action: 'prepare' | 'select' | 'regenerate', choice: Choice) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, asset: choice.asset_id, attempts: item.attempts,
          revision: item.export_revision, preview: action === 'select' ? choice.preview_id : undefined }) });
      if (!res.ok) {
        setError(res.status === 409 ? 'Draft or media changed. Refresh first.' : 'Unable to update this Story.');
        return;
      }
      if (action === 'prepare') retry(n => n + 1);
      else if (action === 'regenerate') onUpdate({ ...item, refresh_requested: true });
      else {
        const updated = await fetch(draft, { cache: 'no-store' });
        if (!updated.ok) throw new Error();
        onUpdate((await updated.json()).item);
      }
    } catch { setError('Refresh the draft before trying again.'); }
    finally { setBusy(false); }
  }
  const current = choices.find(c => c.selected);
  const others = choices.filter(c => !c.selected);
  const prepare = others.some(c => !c.preview_id && (c.failed || !c.preparing));
  return <section className="mb-4 border-b border-[var(--border)] pb-4">
    {current && <>
      {others.length > 0 && <>
        <h2 className="font-semibold">Compare {choices.length} Stories</h2>
        <p className="mb-2 mt-1 text-sm text-[var(--muted)]">Story 1 is selected. Switching previews only changes this draft.</p>
        <div className="grid grid-cols-2 gap-2">
          {others.map((choice, index) => (
            <Alternative key={choice.asset_id + choice.preview_id} choice={choice} number={index + 2}
              url={url} busy={busy} onSelect={() => void change('select', choice)}/>
          ))}
        </div>
        {prepare && <button type="button" disabled={busy} onClick={() => void change('prepare', current)}
          className="cockpit-btn-secondary mt-2 min-h-11 w-full">Render missing previews</button>}
      </>}
      <button type="button" disabled={busy} onClick={() => void change('regenerate', current)}
        className="cockpit-btn-secondary mt-2 min-h-11 w-full">Regenerate Story</button>
      <p className="mt-1 text-xs text-[var(--muted)]">
        {current.media_type === 'video' && Number(current.duration_seconds) > 15
          ? 'Uses another 15-second section of this clip.' : 'Rebuilds the overlay on the same ' + (current.media_type === 'image' ? 'photo.' : 'clip.')}
      </p>
    </>}
    {busy && <p role="status" className="text-sm">Updating draft…</p>}
    {error && <p role="alert" className="text-sm text-[var(--warn)]">{error}</p>}
  </section>;
}
