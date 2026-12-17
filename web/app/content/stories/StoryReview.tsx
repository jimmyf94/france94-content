'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';

import type { StoryDraft } from '@/lib/strava-stories';

import { StoryMedia } from './StoryMedia';

const endpoint = '/api/content-review/stories';
const queue = '/content/stories';

function title(item: StoryDraft) {
  const km = item.distance_m && item.distance_m > 0
    ? Intl.NumberFormat('en-GB', { maximumFractionDigits: 2 }).format(item.distance_m / 1000)
    : null;
  return km ? `${item.discipline} · ${km} km` : item.discipline;
}

function Details({ item }: { item: StoryDraft }) {
  const date = new Date(item.activity_date + 'T00:00:00Z').toLocaleDateString('en-GB', {
    day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC',
  });
  return (
    <p className="text-sm text-[var(--muted)]">
      <time dateTime={item.activity_date}>{date}</time>
      {' · '}{item.media_type === 'video' ? 'Video' : 'Photo'}
      {' · '}{item.layout === 'stats' ? 'Stats' : 'Recap'}
    </p>
  );
}

function Queue({ items }: { items: StoryDraft[] }) {
  return (
    <>
      <div className="mb-5 flex items-center justify-between gap-3">
        <h1 className="text-xl font-semibold">Strava Stories</h1>
        <span className="text-sm text-[var(--muted)]">{items.length} to review</span>
      </div>
      {items.length === 0 && (
        <p className="rounded-xl border border-[var(--border)] p-5 text-sm text-[var(--muted)]">
          No Stories to review. Drafts appear when a Strava overlay matches a photo or video
          from the same day and discipline.
        </p>
      )}
      <ul className="divide-y divide-[var(--border)]">
        {items.map(item => (
          <li key={item.id}>
            <Link href={`${queue}/${item.id}`} className="group flex items-center justify-between gap-3 py-4">
              <div className="min-w-0">
                <h2 className="mb-1 font-semibold group-hover:text-[var(--accent)]">{title(item)}</h2>
                <Details item={item} />
                {item.source_title && <p className="mt-1 truncate text-sm">{item.source_title}</p>}
              </div>
              <span className="text-xl text-[var(--accent)]" aria-hidden>→</span>
            </Link>
          </li>
        ))}
      </ul>
    </>
  );
}

function Review({ draft }: { draft: StoryDraft }) {
  const [item, setItem] = useState(draft);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const ready = item.status === 'ready';

  async function save(status: StoryDraft['status']) {
    if (busy) return;
    if (status === 'shared' && !window.confirm('Already posted this Story on Instagram? This only updates Studio.')) return;
    setBusy(true);
    setError(false);
    try {
      const res = await fetch(`${endpoint}/${item.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status }),
      });
      if (!res.ok) throw new Error();
      const { item: updated } = await res.json();
      setItem(updated);
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <h1 className="text-xl font-semibold">{title(item)}</h1>
        <Details item={item} />
      </div>
      <StoryMedia item={item} mediaUrl={`${endpoint}/${item.id}/media`}>
        <footer className="mt-4 border-t border-[var(--border)] pt-3">
          {ready ? (
            <div className="flex items-center justify-between gap-2">
              <button disabled={busy} className="min-h-11 text-sm text-[var(--muted)] hover:text-white" onClick={() => void save('dismissed')}>
                Dismiss
              </button>
              <button disabled={busy} className="cockpit-btn-secondary min-h-11" onClick={() => void save('shared')}>
                Mark as posted
              </button>
            </div>
          ) : (
            <div className="flex items-center justify-between gap-2">
              <p role="status" className="text-sm">{item.status === 'shared' ? 'Marked as posted' : 'Dismissed'}</p>
              <button disabled={busy} className="cockpit-btn-secondary min-h-11" onClick={() => void save('ready')}>Reopen</button>
            </div>
          )}
          {error && <p role="alert" className="mt-2 text-sm text-[var(--bad)]">Couldn’t update this draft. Refresh and try again.</p>}
        </footer>
      </StoryMedia>
    </>
  );
}

export function StoryReview({ id }: { id?: string }) {
  const [items, setItems] = useState<StoryDraft[] | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const res = await fetch(id ? `${endpoint}/${id}` : endpoint, {
          signal: controller.signal, cache: 'no-store',
        });
        if (res.status === 401) {
          window.location.assign('/login?next=' + encodeURIComponent(window.location.pathname));
          return;
        }
        if (res.status === 404) return setError('This Story is no longer available.');
        if (!res.ok) throw new Error();
        const json = await res.json();
        if (!controller.signal.aborted) setItems(id ? [json.item] : json.items);
      } catch {
        if (!controller.signal.aborted) setError('Couldn’t load Stories.');
      }
    }
    void load();
    return () => controller.abort();
  }, [id]);

  return (
    <main className="scrollbar-thin min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto max-w-3xl px-4 pb-12 pt-3 sm:px-6 sm:pt-6">
        {id && <Link href={queue} className="mb-2 inline-flex min-h-11 items-center gap-2 text-sm text-[var(--muted)] hover:text-white">← All Stories</Link>}
        {error ? (
          <p role="alert" className="text-sm">{error} <button className="text-[var(--accent)] underline" onClick={() => window.location.reload()}>Retry</button></p>
        ) : !items ? (
          <p role="status" className="text-sm text-[var(--muted)]">Loading Stories…</p>
        ) : id ? <Review draft={items[0]} /> : <Queue items={items} />}
      </div>
    </main>
  );
}
