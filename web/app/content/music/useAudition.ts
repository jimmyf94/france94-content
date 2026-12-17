'use client';

import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import type { MusicTrack } from '@/lib/music/types';
import { errorText, keyFor, request } from './client';

type Clip = { previewUrl: string; highlightMs?: number; expiresAt?: string };
type Player = { key: string; phase: 'preparing' | 'play' | 'playing' };

export function useAudition(video?: RefObject<HTMLVideoElement | null>, seconds = 15) {
  const [player, setPlayer] = useState<Player | null>(null);
  const [error, setError] = useState('');
  const current = useRef<{ close: () => void; start: () => void } | null>(null);
  const streams = useRef(new Map<string, Clip & { until: number }>());

  const stop = useCallback(() => {
    current.current?.close();
    current.current = null;
    setPlayer(null);
    setError('');
  }, []);
  useEffect(() => () => current.current?.close(), []);

  async function audition(track: MusicTrack) {
    const key = keyFor(track);
    if (player?.key === key) {
      if (player.phase === 'play') current.current?.start();
      else stop();
      return;
    }
    stop();
    const film = video?.current;
    if (video && !film) {
      setError('Wait for the Reel to load, then tap Play.');
      return;
    }
    setPlayer({ key, phase: 'preparing' });
    const audio = new Audio();
    audio.preload = 'auto';
    const wasMuted = film?.muted ?? false;
    const controller = new AbortController();
    const { signal } = controller;
    let destroy: (() => void) | undefined;
    let startTime = 0;
    let started = false;
    const startTimer = () => window.setTimeout(() => fail('Preview took too long to load. Try again.'), 24000);
    let timeout = startTimer();

    function fail(message: string) {
      if (!signal.aborted) {
        stop();
        setError(message);
      }
    }
    function close() {
      controller.abort();
      window.clearTimeout(timeout);
      audio.pause();
      destroy?.();
      audio.removeAttribute('src');
      audio.load();
      if (film) {
        film.pause();
        film.muted = wasMuted;
      }
    }
    async function start() {
      if (signal.aborted) return;
      window.clearTimeout(timeout);
      timeout = startTimer();
      setPlayer({ key, phase: 'preparing' });
      try {
        if (film) {
          film.currentTime = 0;
          film.muted = true;
        }
        audio.currentTime = startTime;
        await Promise.all([audio.play(), film?.play()]);
        if (signal.aborted) return;
        window.clearTimeout(timeout);
        started = true;
        setPlayer({ key, phase: 'playing' });
      } catch (e) {
        if (signal.aborted) return;
        if (e instanceof Error && e.name === 'NotAllowedError') {
          // Safari may require a new tap once metadata has arrived. Reuse
          // the loaded player, so this never makes a second stream request.
          window.clearTimeout(timeout);
          audio.pause();
          film?.pause();
          setPlayer({ key, phase: 'play' });
        } else fail('Can’t play this preview. Try another track.');
      }
    }
    current.current = { close, start };
    film?.pause();
    if (film) film.muted = true;
    const finish = () => { if (!signal.aborted) stop(); };
    const stopIfStarted = () => { if (started) finish(); };
    film?.addEventListener('ended', finish, { signal });
    film?.addEventListener('pause', stopIfStarted, { signal });
    film?.addEventListener('volumechange', () => { if (!film.muted) finish(); }, { signal });
    audio.addEventListener('ended', finish, { signal });
    audio.addEventListener('pause', stopIfStarted, { signal });
    audio.addEventListener('timeupdate', () => {
      if (!started) return;
      if (audio.currentTime >= startTime + seconds) return finish();
      if (film && !film.seeking && Math.abs(audio.currentTime - startTime - film.currentTime) > .35) {
        audio.currentTime = startTime + film.currentTime;
      }
    }, { signal });
    const failed = () => {
      if (signal.aborted) return;
      streams.current.delete(key);
      fail('This preview is unavailable. Try again or refresh the list.');
    };
    audio.addEventListener('error', failed, { signal });
    try {
      let clip: Clip;
      const native = audio.canPlayType('application/vnd.apple.mpegurl') || audio.canPlayType('application/x-mpegURL');
      if (track.provider === 'epidemic') {
        const Hls = native ? null : (await import('hls.js')).default;
        if (signal.aborted) return;
        if (Hls && !Hls.isSupported()) return fail('This browser can’t play Epidemic previews. Try Safari or Chrome.');
        const cached = streams.current.get(key);
        if (cached && cached.until > Date.now()) clip = cached;
        else {
          clip = await request<Clip>({ action: 'preview', id: track.id, duration: Math.min(seconds, 60) }, undefined, signal);
          if (signal.aborted) return;
          const until = Math.min(Date.now() + 15 * 60_000, clip.expiresAt ? Date.parse(clip.expiresAt) - 60_000 : Infinity);
          streams.current.set(key, { ...clip, until });
        }
        if (Hls) {
          const hls = new Hls({ maxBufferLength: 25, startPosition: (clip.highlightMs ?? 0) / 1000 });
          destroy = () => hls.destroy();
          hls.on(Hls.Events.ERROR, (_, detail) => { if (detail.fatal) failed(); });
          hls.loadSource(clip.previewUrl);
          hls.attachMedia(audio);
        }
      } else {
        if (!track.previewUrl) return failed();
        clip = { previewUrl: track.previewUrl };
      }
      audio.addEventListener('loadedmetadata', () => {
        startTime = Math.max(0, Math.min((clip.highlightMs || 0) / 1000, (audio.duration || seconds) - seconds));
        void start();
      }, { once: true, signal });
      if (!destroy) {
        audio.src = clip.previewUrl;
        audio.load();
      }
    } catch (e) {
      fail(errorText(e));
    }
  }
  return { player, audition, stop, error };
}
