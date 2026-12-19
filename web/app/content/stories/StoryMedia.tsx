import { useEffect, useState } from 'react';

import type { StoryDraft } from '@/lib/strava-stories';

import { StoryActions } from './StoryActions';

const mention = '@france94tri';

function Sticker({ name, value }: { name: string; value: string }) {
  const [feedback, setFeedback] = useState('');
  useEffect(() => {
    if (!feedback) return;
    const timeout = setTimeout(() => setFeedback(''), 3000);
    return () => clearTimeout(timeout);
  }, [feedback]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setFeedback('Copied');
    } catch {
      setFeedback('Select text to copy');
    }
  }

  return (
    <div className="flex items-center justify-between gap-2 border-[var(--border)] py-2 first-of-type:border-b">
      <div>
        <p className="text-xs text-[var(--muted)]">{name} sticker</p>
        <p className="select-all break-all text-sm font-medium">{value}</p>
      </div>
      <button className="min-h-11 min-w-11 text-right text-sm text-[var(--accent)]" aria-label={`Copy ${name} sticker`} onClick={() => void copy()}>
        <span aria-live="polite">{feedback || 'Copy'}</span>
      </button>
    </div>
  );
}

type Media = { url: string; file?: File };

export function StoryMedia({ item, mediaUrl, onUpdate }: {
  item: StoryDraft;
  mediaUrl: string;
  onUpdate: (item: StoryDraft) => void;
}) {
  const [media, setMedia] = useState<Media | null>(null);
  const [preview, setPreview] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [shareError, setShareError] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [copy, setCopy] = useState<'copied' | 'failed'>();
  const copyOnShare = !!media?.file && typeof navigator.clipboard?.writeText === 'function'
    && copy !== 'failed' && !shareError;
  const video = item.media_type === 'video';
  const filename = `France94-${item.activity_date}-${item.id}.${video ? 'mp4' : 'jpg'}`;

  useEffect(() => {
    // Safari needs share() in the tap handler, before any asynchronous download.
    if (typeof navigator.share !== 'function' || typeof navigator.canShare !== 'function') {
      setMedia({ url: mediaUrl });
      return;
    }
    const controller = new AbortController();
    let localUrl: string | undefined;
    async function prepare() {
      try {
        const res = await fetch(mediaUrl, { signal: controller.signal, cache: 'no-store' });
        if (!res.ok) throw new Error();
        const blob = await res.blob();
        if (controller.signal.aborted) return;
        const type = video ? 'video/mp4' : 'image/jpeg';
        if (!blob.size || blob.type.split(';')[0] !== type) throw new Error();
        const file = new File([blob], filename, { type });
        const supported = navigator.canShare({ files: [file] });
        localUrl = URL.createObjectURL(file);
        setMedia({ url: localUrl, file: supported ? file : undefined });
      } catch {
        // A signed redirect may work for playback even if the browser blocks a CORS fetch.
        if (!controller.signal.aborted) setMedia({ url: mediaUrl });
      }
    }
    void prepare();
    return () => {
      controller.abort();
      if (localUrl) URL.revokeObjectURL(localUrl);
    };
  }, [filename, mediaUrl, video]);

  async function copyMention() {
    try {
      await navigator.clipboard.writeText(mention);
      setCopy('copied');
    } catch {
      setCopy('failed');
    }
  }

  async function share() {
    if (!media?.file || sharing) return;
    setSharing(true);
    setShareError(false);
    // Both APIs need the same tap. Awaiting the clipboard can block iOS sharing.
    if (copyOnShare) void copyMention();
    try {
      await navigator.share({ files: [media.file] });
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'AbortError')) setShareError(true);
    } finally {
      setSharing(false);
    }
  }

  return (
    <div className="grid items-center gap-4 md:grid-cols-[minmax(0,0.95fr)_minmax(0,1.05fr)] md:gap-8">
      <div className="mx-auto grid aspect-[9/16] w-[min(100%,26dvh)] place-items-center overflow-hidden rounded-xl border border-[var(--border)] bg-black md:w-[min(100%,37dvh)]">
        {preview === 'failed' ? (
          <p role="alert" className="p-3 text-center text-sm">Preview unavailable. Refresh to try again.</p>
        ) : !media ? (
          <p role="status" className="animate-pulse text-sm text-[var(--muted)]">Preparing Story…</p>
        ) : video ? (
          <video
            src={media.url} className="h-full w-full object-contain" controls playsInline preload="auto"
            onLoadedData={() => setPreview('ready')} onCanPlay={() => setPreview('ready')}
            onPlaying={() => setPreview('ready')} onError={() => setPreview('failed')}
          />
        ) : (
          <img
            src={media.url} alt={`${item.discipline} Story with Strava overlay`} className="h-full w-full object-contain"
            onLoad={() => setPreview('ready')} onError={() => setPreview('failed')}
          />
        )}
      </div>
      <div className="min-w-0">
        {item.source_title && <p className="mb-3 line-clamp-2 break-words text-sm text-[var(--muted)]">{item.source_title}</p>}
        <StoryActions item={item} previewReady={preview === 'ready'} onUpdate={onUpdate}>
          <section>
            <h2 className="font-semibold">Post with stickers</h2>
            <p className="mt-1 text-sm leading-relaxed text-[var(--muted)]">
              Sharing sends the file only. In Instagram Stories, tap <strong>Mention</strong>, paste or type {mention} and select the account.
              Add <strong>Link</strong> for france94.fr.
            </p>
            <div className="my-3 flex flex-wrap gap-2">
              {!media && <button className="cockpit-btn-primary min-h-11 flex-1" disabled>Preparing…</button>}
              {media?.file && (
                <button className="cockpit-btn-primary min-h-11 grow" disabled={sharing} onClick={() => void share()}>
                  {sharing ? 'Sharing…' : copyOnShare ? 'Copy @france94tri & share…' : 'Share file…'}
                </button>
              )}
              <a
                href={media?.file ? media.url : `${mediaUrl}&download=1`}
                download={filename}
                className={`${!media || media.file ? 'cockpit-btn-secondary' : 'cockpit-btn-primary flex-1'} inline-flex min-h-11 items-center justify-center`}
              >
                Download {video ? 'MP4' : 'JPG'}
              </a>
            </div>
            {shareError && <p role="alert" className="mt-2 text-sm text-[var(--bad)]">Sharing failed. Try sharing the file alone or download it.</p>}
            {copy === 'failed' && <p role="alert" className="text-sm text-[var(--warn)]">Copy failed. Type {mention} in the Mention sticker.</p>}
            {copy === 'copied' && <p role="status" className="text-sm text-[var(--muted)]">Handle copied. Select the account in Instagram to tag it.</p>}
            <Sticker name="Mention" value={mention} />
            <Sticker name="Link" value="https://france94.fr" />
          </section>
        </StoryActions>
      </div>
    </div>
  );
}
