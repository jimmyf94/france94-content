'use client';

import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { defaultFontWeight, FONT_CATALOG, resolveFont } from '@fr94/reel-font-catalog';
import type { TimelineOverlay } from '@fr94/reel-timeline';
import css from './TimelineFontPicker.module.css';

type Face = { id: string; name: string };
type Props = {
  cue: TimelineOverlay;
  patch: (values: Partial<TimelineOverlay>) => void;
  children: ReactNode;
};
const api = '/api/content-review/fonts';
const weights: Record<number, string> = {
  100: 'Thin', 200: 'Extra light', 300: 'Light', 400: 'Regular', 500: 'Medium',
  600: 'Semibold', 700: 'Bold', 800: 'Extra bold', 900: 'Black',
};
const brand = FONT_CATALOG.filter(f => f.group === 'France94');
const other = FONT_CATALOG.filter(f => f.group !== 'France94');

// Font samples load only when scrolled into view. The Reel preview itself uses
// the shared caption renderer, independent of browser font support.
export function FontSample({ id, weight = defaultFontWeight(id), italic = false }: {
  id: string; weight?: number; italic?: boolean;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  const { url, bold, slant, squeeze } = resolveFont(id, weight, italic);
  useEffect(() => {
    const el = ref.current!;
    const family = 'studio-sample-' + id + '-' + weight + (italic ? 'i' : '');
    const face = new FontFace(family, 'url(' + JSON.stringify(url) + ')');
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return;
      observer.disconnect();
      document.fonts.add(face);
      el.style.fontFamily = family + ', sans-serif';
    });
    observer.observe(el);
    return () => {
      observer.disconnect();
      document.fonts.delete(face);
    };
  }, [id, weight, italic, url]);
  return <span aria-hidden="true" ref={ref} className={css.sample} style={{
    fontWeight: bold ? 'bold' : 'normal', fontStyle: slant ? 'italic' : 'normal', transform: 'scaleX(' + squeeze + ')',
  }}>Aa 94</span>;
}

async function request<T>(init: RequestInit, fallback: string): Promise<T> {
  const response = await fetch(api, { ...init, credentials: 'same-origin', cache: 'no-store' });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result) throw new Error(result?.error || fallback);
  return result;
}

export function TimelineFontPicker({ cue, patch, children }: Props) {
  const id = cue.font ?? 'sans';
  const [custom, setCustom] = useState<Face[]>([]);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [highlight, setHighlight] = useState('');
  const [listError, setListError] = useState('');
  const [uploadError, setUploadError] = useState('');
  const [uploading, setUploading] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const picker = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const upload = useRef<AbortController | null>(null);
  const latestPatch = useRef(patch);
  const listId = useId();
  const face = FONT_CATALOG.find(f => f.id === id);
  const name = face?.name ?? custom.find(f => f.id === id)?.name ?? 'Uploaded font';
  const weight = cue.weight ?? defaultFontWeight(id);
  const groups = new Map<string, Face[]>();
  const filter = query.trim().toLocaleLowerCase();
  const items = [...brand, ...custom.map(f => ({ ...f, group: 'Uploaded' })), ...other]
    .filter(f => (f.name + ' ' + f.group).toLocaleLowerCase().includes(filter));
  const cursor = Math.max(0, items.findIndex(f => f.id === highlight));
  for (const f of items) {
    if (!groups.has(f.group)) groups.set(f.group, []);
    groups.get(f.group)!.push(f);
  }

  useLayoutEffect(() => { latestPatch.current = patch; }, [patch]);
  useEffect(() => () => upload.current?.abort(), []);
  useEffect(() => {
    if (!open && !id.startsWith('custom-')) return;
    const controller = new AbortController();
    setListError('');
    request<{ fonts: Face[] }>({ signal: controller.signal }, 'Could not load uploaded fonts.')
      .then(({ fonts }) => {
        if (!controller.signal.aborted) setCustom(fonts);
      }).catch(e => {
        if (!controller.signal.aborted) setListError(e.message);
      });
    return () => controller.abort();
  }, [open, id]);

  useLayoutEffect(() => {
    if (!open) return;
    search.current?.focus({ preventScroll: true });
    menu.current?.scrollIntoView({ block: 'nearest' });
    const dismiss = (e: Event) => {
      if (e.target instanceof Node && !picker.current?.contains(e.target)) setOpen(false);
    };
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('focusin', dismiss);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('focusin', dismiss);
    };
  }, [open]);
  useLayoutEffect(() => {
    if (open) menu.current?.querySelector('[data-active="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [open, cursor, query]);

  function close() {
    setOpen(false);
    trigger.current?.focus();
  }
  function choose(font: string) {
    close();
    if (font !== id) patch({ font, weight: defaultFontWeight(font) });
  }
  function navigate(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'Escape') close();
    else if (e.key === 'Enter' && items[cursor]) choose(items[cursor].id);
    else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const next = items[cursor + (e.key === 'ArrowDown' ? 1 : -1)];
      if (next) setHighlight(next.id);
    }
    else return;
    e.preventDefault();
  }
  async function add(file: File) {
    if (!file.size || !/\.(ttf|otf|woff)$/i.test(file.name)) {
      return setUploadError('Choose a TTF, OTF or WOFF font.');
    }
    if (file.size > 3 * 1024 * 1024) return setUploadError('Choose a font up to 3 MiB.');
    const data = new FormData();
    data.append('file', file);
    const controller = new AbortController();
    upload.current = controller;
    setUploading(true);
    setUploadError('');
    try {
      const { font } = await request<{ font: Face }>({ method: 'POST', body: data, signal: controller.signal },
        'Could not upload this font. Try again.');
      if (controller.signal.aborted) return;
      setCustom(prev => [...prev, font]);
      latestPatch.current({ font: font.id, weight: defaultFontWeight(font.id) });
    } catch (e) {
      if (!controller.signal.aborted) setUploadError(e instanceof Error ? e.message : 'Upload failed.');
    } finally {
      if (!controller.signal.aborted) setUploading(false);
    }
  }

  return <>
    <div ref={picker} className={css.picker}>
      <div className={css.heading}>
        <span>Font</span>
        <input ref={input} type="file" hidden accept=".ttf,.otf,.woff" aria-label="Upload font file"
          onChange={e => {
            const file = e.target.files?.[0];
            e.target.value = '';
            if (file) void add(file);
          }} />
        <button type="button" className={css.upload} disabled={uploading}
          title="Upload a TTF, OTF or WOFF up to 3 MiB to your private Studio library"
          onClick={() => { setOpen(false); input.current?.click(); }}>
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
            <path d="M8 11V2m-4 4 4-4 4 4M2 10v4h12v-4" />
          </svg>
          {uploading ? 'Uploading…' : 'Upload font'}
        </button>
      </div>
      <button ref={trigger} type="button" className={css.trigger} aria-label="Font" aria-expanded={open}
        title={name} disabled={uploading} onClick={() => {
          setQuery(''); setHighlight(''); setOpen(!open); setUploadError('');
        }}>
        <span className={css.name}>{name}</span>
        <FontSample id={id} weight={weight} italic={cue.italic} />
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
          <path d={open ? 'M4 10l4-4 4 4' : 'M4 6l4 4 4-4'} />
        </svg>
      </button>
      {uploadError && <p role="alert">{uploadError}</p>}
      {!open && !face && listError && <p role="alert">{listError}</p>}
      {open && <div ref={menu} className={css.menu}>
        <input ref={search} type="search" role="combobox" aria-label="Search fonts" autoComplete="off"
          placeholder="Search fonts" aria-controls={listId} aria-expanded="true"
          aria-activedescendant={items[cursor] ? listId + '-' + items[cursor].id : undefined}
          value={query} onChange={e => { setQuery(e.target.value); setHighlight(''); }} onKeyDown={navigate} />
        <div id={listId} role="listbox" aria-label="Fonts" className={css.list}>
          {[...groups].map(([group, fonts]) => (
            <div key={group} role="group" aria-label={group}>
              <div className={css.category}>{group}</div>
              {fonts.map(f => (
                <button key={f.id} type="button" id={listId + '-' + f.id} role="option" tabIndex={-1}
                  aria-selected={f.id === id} data-active={items[cursor]?.id === f.id} className={css.option}
                  title={f.name} onMouseDown={e => e.preventDefault()} onClick={() => choose(f.id)}>
                  <span className={css.name}>{f.name}</span>
                  <FontSample id={f.id} />
                  <span className={css.mark} aria-hidden="true">{f.id === id ? '✓' : ''}</span>
                </button>
              ))}
            </div>
          ))}
          {!items.length && <p role="status">No matching fonts.</p>}
        </div>
        {listError && <p role="alert">{listError}</p>}
        <small>Private uploads · TTF, OTF, WOFF · 3 MiB max</small>
      </div>}
    </div>
    <div className={css.style}>
      <label>Weight
        <select value={weight} aria-label="Weight" onChange={e => patch({ weight: Number(e.target.value) })}>
          {(face?.weights ?? [400, 700]).map(w => <option value={w} key={w}>{weights[w]} · {w}</option>)}
        </select>
      </label>
      <button type="button" aria-label="Italic" title="Italic" aria-pressed={!!cue.italic}
        className={css.italic} onClick={() => patch({ italic: !cue.italic })}>I</button>
      {children}
    </div>
  </>;
}
