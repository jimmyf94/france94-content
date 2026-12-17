import Link from 'next/link';
import { MusicPanel } from './MusicPanel';

export default function MusicPage() {
  return (
    <main className="scrollbar-thin min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto max-w-2xl px-4 pb-14 pt-5 sm:px-6 sm:pt-8">
        <h1 className="text-xl font-semibold">Music</h1>
        <p className="mb-5 mt-1 text-sm text-[var(--muted)]">
          Save your favorites here. Open a <Link className="text-[var(--accent)] underline" href="/content/weekly-reels">weekly Reel</Link> to
          match the footage and try tracks with the video.
        </p>
        <MusicPanel />
      </div>
    </main>
  );
}
