import { useEffect, useRef, useState, type ReactNode } from 'react';

import { StoryOptions } from './StoryOptions';
import type { StoryDraft, StoryPublishInfo } from '@/lib/strava-stories';

// A timeout can happen after Instagram accepts a Story. Only a status check is safe then.
async function publishInfo(url: string, init: RequestInit): Promise<StoryPublishInfo> {
  try {
    const res = await fetch(url, { cache: 'no-store', redirect: 'error', ...init });
    const data: StoryPublishInfo = await res.json();
    if (['available', 'unavailable', 'publishing', 'uncertain', 'published', 'failed'].includes(data.state)
      && (data.username === null || typeof data.username === 'string')
      && (data.message == null || typeof data.message === 'string')) {
      return data;
    }
  } catch {
    // Missing or malformed responses never authorize another publication.
  }
  return { state: 'uncertain', username: null, message: 'Studio couldn’t verify the publishing status.' };
}

export function StoryActions({ item, onUpdate, previewReady, children }: {
  item: StoryDraft;
  onUpdate: (updated: StoryDraft) => void;
  previewReady: boolean;
  children: ReactNode;
}) {
  const draftUrl = `/api/content-review/stories/${item.id}`;
  const url = `${draftUrl}/publish`;
  const [info, setInfo] = useState<StoryPublishInfo | null>(null);
  const [pending, setPending] = useState<'publishing' | 'saving' | null>(null);
  const [saveError, setSaveError] = useState(false);
  const inFlight = useRef(false);
  const processing = useRef(false);

  useEffect(() => {
    if (pending || (info && info.state !== 'publishing')) return;
    // The server owns the approved job. Reloads and progress checks are GET-only.
    const polling = info?.state === 'publishing';
    if (polling) processing.current = true;
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      const result = await publishInfo(url, { signal: controller.signal });
      if (controller.signal.aborted) return;
      if (processing.current && result.state === 'available') {
        setInfo({ ...result, state: 'failed', message: 'Studio didn’t post this Story. Review it before trying again.' });
      } else {
        setInfo(result);
      }
      if (result.state !== 'publishing' && result.state !== 'uncertain') processing.current = false;
    }, polling ? 10_000 : 0);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [url, info, pending]);

  function checkStatus() {
    setInfo(null);
  }

  const editable = info && ['available', 'unavailable', 'failed'].includes(info.state) && !item.refresh_requested;
  const target = info?.username;
  const direct = editable && info.state !== 'unavailable' && target && item.status === 'ready';

  async function publishNow() {
    if (!direct || !previewReady || inFlight.current) return;
    if (!window.confirm(
      `Publish this Story live on @${target} now?\n\nStudio will ask Instagram to tag @france94tri. No link sticker.\n\nTo add france94.fr, cancel and use “Post with stickers”.`,
    )) return;
    inFlight.current = true;
    setPending('publishing');
    setSaveError(false);
    const result = await publishInfo(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        confirm: true, username: target, attempts: item.attempts, export_revision: item.export_revision,
      }),
    });
    setInfo(result);
    setPending(null);
    inFlight.current = false;
  }

  async function save(status: StoryDraft['status']) {
    if (!editable || inFlight.current) return;
    if (status === 'shared' && !window.confirm('Already posted this Story on Instagram? This only updates Studio.')) return;
    inFlight.current = true;
    setPending('saving');
    setSaveError(false);
    try {
      const res = await fetch(draftUrl, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status }),
      });
      if (!res.ok) throw new Error();
      const { item: updated } = await res.json();
      onUpdate(updated);
      checkStatus();
    } catch {
      setSaveError(true);
    } finally {
      setPending(null);
      inFlight.current = false;
    }
  }

  if (pending === 'publishing') {
    return <p role="status">Publishing to @{target}… Video processing can take up to 5 minutes.</p>;
  }
  if (pending === 'saving' || !info) {
    return <p role="status">{pending ? 'Saving…' : 'Checking publishing status…'}</p>;
  }
  if (info.state === 'published') {
    return (
      <div role="status">
        <p className="font-medium text-[var(--good)]">Posted to {target ? `@${target}` : 'Instagram'}.</p>
        {info.message && <p className="mt-2 text-sm">{info.message}</p>}
      </div>
    );
  }
  if (info.state === 'publishing' || info.state === 'uncertain') {
    return (
      <div className="space-y-3">
        <p role="status" className="font-medium">{info.state === 'publishing'
          ? `Publishing to ${target ? '@' + target : 'Instagram'}…` : 'Publication unconfirmed'}</p>
        {info.message && <p className="text-sm text-[var(--muted)]">{info.message}</p>}
        <p className="text-sm">{info.state === 'publishing'
          ? 'Video processing can take up to 5 minutes. Studio checks the status automatically.'
          : 'Check Instagram before posting again to avoid a duplicate.'}</p>
        <button className="cockpit-btn-secondary min-h-11" onClick={checkStatus}>Check status</button>
      </div>
    );
  }

  return (
    <>
      {item.status === 'ready' ? (
        <>
          {info.state === 'failed' && <p role="alert" className="mb-3 text-sm text-[var(--warn)]">{info.message || 'Instagram couldn’t publish this Story.'}</p>}
          {info.state === 'unavailable' && info.message && <p className="mb-3 text-sm text-[var(--muted)]">{info.message}</p>}
          <StoryOptions item={item} onUpdate={onUpdate}/>
          {direct && (
            <section className="mb-4 border-b border-[var(--border)] pb-4">
              <h2 className="break-all font-semibold">Publish now to @{target}</h2>
              <p className="my-2 text-sm text-[var(--muted)]">
                Instagram adds the @france94tri tag when posting. It won’t appear in this preview. <strong className="text-[var(--text)]">No link sticker.</strong>
              </p>
              <button className="cockpit-btn-secondary min-h-11 w-full disabled:opacity-50" onClick={() => void publishNow()} disabled={!previewReady}>
                Publish directly
              </button>
              {!previewReady && <p className="mt-1 text-xs text-[var(--muted)]">Load the preview first. For video, tap play.</p>}
            </section>
          )}
          {children}
          <footer className="mt-3 flex items-center justify-between gap-2 border-t border-[var(--border)] pt-3">
            <button className="min-h-11 text-sm text-[var(--muted)] hover:text-white" onClick={() => void save('dismissed')}>
              Dismiss
            </button>
            <button className="cockpit-btn-secondary min-h-11" onClick={() => void save('shared')}>
              Mark as posted
            </button>
          </footer>
        </>
      ) : (
        <div className="flex items-center justify-between gap-2">
          <p role="status" className="text-sm">{item.status === 'shared' ? 'Marked as posted' : 'Dismissed'}</p>
          <button className="cockpit-btn-secondary min-h-11" onClick={() => void save('ready')}>Reopen</button>
        </div>
      )}
      {saveError && <p role="alert" className="mt-2 text-sm text-[var(--bad)]">Couldn’t update this draft. Refresh and try again.</p>}
    </>
  );
}
