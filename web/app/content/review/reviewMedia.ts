import type { PostCandidate, ReviewDriveFile } from './types';

/** Mount source media only when the current workspace actually displays it. */
export function needsReviewSources(
  candidate: Pick<PostCandidate, 'post_type' | 'reel_instructions'> | null,
  { desktop, detailReady, showSources }: {
    desktop: boolean | null;
    detailReady: boolean;
    showSources: boolean;
  },
) {
  if (!candidate || desktop === null) return false;
  if (candidate.post_type !== 'reel') return true;
  if (!desktop) return showSources;
  // The list omits reel_instructions. Wait until we know if the desktop
  // workspace shows just the timeline export or the legacy source grid.
  if (!detailReady) return false;
  const spec = candidate.reel_instructions;
  return !(spec && typeof spec === 'object' && 'timeline' in spec && spec.timeline);
}

export function reviewSourceUrl(
  file: Pick<ReviewDriveFile, 'id' | 'sourceAssetId'>,
  candidateId: string,
  fromReviewFolder: boolean,
) {
  // Copies can be edited in Drive. A filename match doesn't make a folder
  // copy interchangeable with its source.
  if (!fromReviewFolder && file.sourceAssetId) {
    return `/api/content-assets/${encodeURIComponent(file.sourceAssetId)}/preview`;
  }
  return `/api/content-review/drive-file/${encodeURIComponent(file.id)}?candidateId=${encodeURIComponent(candidateId)}`;
}

export function visibleReviewSlide(scrollLeft: number, width: number, count: number) {
  // iOS reports negative/oversized scrollLeft during rubber-banding.
  if (width <= 0 || count <= 1) return 0;
  return Math.max(0, Math.min(count - 1, Math.round(scrollLeft / width)));
}

let playing: HTMLVideoElement | null = null;

export function attachReviewVideo(
  node: HTMLVideoElement,
  src: string,
  videoRef?: { current: HTMLVideoElement | null },
) {
  if (videoRef) videoRef.current = node;
  // React can reuse a previously detached node (e.g. Strict Mode).
  if (node.getAttribute('src') !== src) node.setAttribute('src', src);
  const onPlay = () => {
    if (playing && playing !== node) playing.pause();
    playing = node;
  };
  node.addEventListener('play', onPlay);
  return () => {
    node.removeEventListener('play', onPlay);
    if (playing === node) playing = null;
    if (videoRef?.current === node) videoRef.current = null;
    // Pausing alone leaves the resource and decoder attached after a swipe.
    node.pause();
    node.removeAttribute('src');
    node.load();
  };
}
