import { isVideoMime, reviewDriveVideoPosterUrl } from '@/lib/review-drive-poster-url';

import type { ReviewDriveFile } from '@/app/content/review/types';

/** Folder listings already requested thumbnailLink. A missing thumbnail
 * should only trigger additional Drive work if that poster is displayed. */
export function enrichReviewDriveFiles(
  files: ReviewDriveFile[],
  candidateId: string,
): ReviewDriveFile[] {
  return files.map(f => ({
    ...f,
    posterUrl: isVideoMime(f.mimeType) && !f.thumbnailLink?.trim()
      ? reviewDriveVideoPosterUrl(f.id, candidateId)
      : f.posterUrl ?? null,
  }));
}
