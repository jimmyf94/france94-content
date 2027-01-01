'use client';

import { useEffect, useState } from 'react';

import { readJsonResponse } from '@/lib/read-json-response';

import type { ReviewDriveFile } from './types';

// Metadata only. Browsing a long queue should not retain every folder or
// start video poster requests for files that are no longer visible.
const cache = new Map<string, ReviewDriveFile[]>();
const MAX_FOLDERS = 16;

export function invalidateCandidateMediaCache(candidateId: string) {
  cache.delete(candidateId);
}

export function useCandidateMedia(candidateId: string | null, reloadNonce = 0): CandidateMediaState {
  const [state, setState] = useState<{
    candidateId: string;
    nonce: number;
    media: CandidateMediaState;
  } | null>(null);

  useEffect(() => {
    if (!candidateId) {
      setState(null);
      return;
    }

    const cached = cache.get(candidateId);
    if (cached) {
      cache.delete(candidateId);
      cache.set(candidateId, cached);
      setState({ candidateId, nonce: reloadNonce, media: { files: cached, loading: false, error: null } });
      return;
    }

    const controller = new AbortController();
    const { signal } = controller;
    void (async () => {
      try {
        const res = await fetch(`/api/content-review/candidates/${candidateId}/files`, {
          credentials: 'include', signal,
        });
        const json = await readJsonResponse<{ files?: ReviewDriveFile[]; error?: string }>(res);
        if (!res.ok) throw new Error(json.error || res.statusText);
        if (signal.aborted) return;
        const files = json.files ?? [];
        cache.set(candidateId, files);
        if (cache.size > MAX_FOLDERS) cache.delete(cache.keys().next().value!);
        setState({ candidateId, nonce: reloadNonce, media: { files, loading: false, error: null } });
      } catch (e) {
        if (signal.aborted) return;
        const error = e instanceof Error ? e.message : String(e);
        setState({ candidateId, nonce: reloadNonce, media: { files: [], loading: false, error } });
      }
    })();
    return () => controller.abort();
  }, [candidateId, reloadNonce]);

  if (!candidateId) return EMPTY_CANDIDATE_MEDIA;
  // Never mount the last candidate's players under the next one's access URL.
  return state?.candidateId === candidateId && state.nonce === reloadNonce ? state.media : LOADING_MEDIA;
}

export type CandidateMediaState = {
  files: ReviewDriveFile[];
  loading: boolean;
  error: string | null;
};

export const EMPTY_CANDIDATE_MEDIA: CandidateMediaState = {
  files: [],
  loading: false,
  error: null,
};

const LOADING_MEDIA: CandidateMediaState = { ...EMPTY_CANDIDATE_MEDIA, loading: true };
