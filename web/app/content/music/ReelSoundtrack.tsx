'use client';

import { useState } from 'react';
import type { MusicTrack } from '@/lib/music/types';
import type { WeeklyReel } from '@/lib/weekly-reels';
import { errorText, request } from './client';

type Props = {
  reel: WeeklyReel;
  selected: MusicTrack | null;
  owner: boolean;
  onClose: () => void;
  onPublishing: (busy: boolean) => void;
  onPublished: () => void;
};

export function ReelSoundtrack({ reel, selected, owner, onClose, onPublishing, onPublished }: Props) {
  const [account, setAccount] = useState('');
  const [caption, setCaption] = useState('');
  const [busy, setBusy] = useState('');
  const [message, setMessage] = useState('');
  const [uncertain, setUncertain] = useState(false);
  const url = '/api/content-review/weekly-reels/' + reel.id + '/soundtrack';
  const attempts = reel.attempts;

  async function run(action: 'clean' | 'account' | 'publish') {
    if (busy) return;
    if (action === 'publish' && (uncertain || !account || selected?.provider !== 'instagram' ||
        !window.confirm('Publish Week ' + reel.week_number + ' to @' + account + ' now with “' +
          selected.title + '” by ' + selected.artist + '? Instagram chooses the excerpt.'))) return;
    onClose();
    setMessage('');
    setBusy(action);
    onPublishing(true);
    try {
      if (action === 'clean') {
        const { url: link, filename } = await request<{url: string; filename: string}>({action, attempts}, url);
        const a = document.createElement('a');
        a.href = link;
        a.download = filename;
        a.referrerPolicy = 'no-referrer';
        a.click();
      } else if (action === 'account') {
        const result = await request<{ username: string }>({action, attempts}, url);
        setAccount(result.username);
      } else {
        const result = await request<{state: string; message: string}>({
          action, attempts, username: account, audioId: selected?.id, caption, confirm: true,
        }, url);
        if (result.state === 'published') return onPublished();
        if (result.state !== 'failed') setUncertain(true);
        setMessage(result.message);
      }
    } catch (e) {
      if (action === 'publish') {
        setUncertain(true);
        setMessage('Studio lost the confirmation. Check Instagram before doing anything else.');
      } else setMessage(errorText(e));
    } finally {
      setBusy('');
      onPublishing(false);
    }
  }

  return (
    <div className="space-y-2 text-sm">
      {selected && <p className="text-xs leading-relaxed text-[var(--muted)]">
        {selected.provider === 'epidemic'
          ? 'Preview only. The saved choice does not change the MP4. Epidemic exports require a production licence.'
          : 'Instagram chooses the excerpt. The mix may differ from this audition. Check commercial rights for sponsored posts.'}
      </p>}
      <div className="flex flex-wrap gap-2">
        <button className="cockpit-btn-secondary min-h-10" disabled={!!busy} onClick={() => void run('clean')}>
          {busy === 'clean' ? 'Removing audio…' : 'Download silent MP4'}
        </button>
        {selected?.provider === 'instagram' && owner && !account && (
          <button className="cockpit-btn-primary min-h-10" disabled={!!busy} onClick={() => void run('account')}>
            {busy === 'account' ? 'Checking account…' : 'Review for Instagram'}
          </button>
        )}
      </div>
      {account && !uncertain && selected?.provider === 'instagram' && (
        <div className="space-y-2 rounded-lg border border-[var(--border)] p-3">
          <p>Week {reel.week_number} · <strong>@{account}</strong></p>
          <p className="text-[var(--muted)]">{selected.title} · {selected.artist}</p>
          <textarea maxLength={2200} className="block w-full rounded-md border border-[var(--border)] bg-[var(--bg)] p-2 text-base"
            rows={3} placeholder="Caption (optional)" aria-label="Caption" value={caption} disabled={!!busy}
            onChange={e => setCaption(e.target.value)} />
          <div className="flex items-center justify-between gap-2">
            <button disabled={!!busy} onClick={() => setAccount('')}>Cancel</button>
            <button className="cockpit-btn-primary min-h-11" disabled={!!busy} onClick={() => void run('publish')}>
              {busy === 'publish' ? 'Posting…' : 'Publish Reel now'}
            </button>
          </div>
        </div>
      )}
      {message && <p role="alert" className="text-[var(--warn)]">{message}</p>}
    </div>
  );
}
