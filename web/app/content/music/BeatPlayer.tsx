'use client';

import { useEffect, useRef, useState } from 'react';

type Props = {
  videoUrl: string;
  audioUrl: string;
  start: number;
  duration: number;
  onProgress?: (seconds: number) => void;
  onError?: (message: string) => void;
};
type Controls = {
  toggle(): void;
  scrub(): void;
  seek(time: number): void;
  release(): void;
};
const clock = (s: number) => Math.floor(s / 60) + ':' + (s % 60).toFixed(1).padStart(4, '0');

export function BeatPlayer({ videoUrl, audioUrl, start, duration, onProgress, onError }: Props) {
  const video = useRef<HTMLVideoElement>(null);
  const audio = useRef<HTMLAudioElement>(null);
  const controls = useRef<Controls | null>(null);
  const [phase, setPhase] = useState<'idle' | 'loading' | 'playing' | 'ended'>('idle');
  const [position, setPosition] = useState(0);
  const [error, setError] = useState('');
  const callbacks = useRef({ onProgress, onError });
  useEffect(() => { callbacks.current = { onProgress, onError }; }, [onProgress, onError]);

  useEffect(() => {
    const film = video.current!;
    const music = audio.current!;
    const controller = new AbortController();
    const { signal } = controller;
    let active = false;
    let resumeAfterScrub = false;
    let generation = 0;
    let frame = 0;
    let cursor = 0;

    function progress(seconds: number) {
      cursor = Math.max(0, Math.min(duration, seconds));
      setPosition(cursor);
      callbacks.current.onProgress?.(cursor);
    }
    function stop(ended = false) {
      active = false;
      generation++;
      cancelAnimationFrame(frame);
      music.pause();
      film.pause();
      film.playbackRate = 1;
      setPhase(ended ? 'ended' : 'idle');
      if (ended) progress(duration);
    }
    function fail(message: string) {
      stop();
      setError(message);
      callbacks.current.onError?.(message);
    }
    function finish() {
      if (!active) return;
      if (music.ended && music.currentTime < start + duration - .1) {
        return fail('The audio preview ends too soon. Choose an earlier start or a longer track.');
      }
      stop(true);
    }
    function seek(seconds: number) {
      progress(seconds);
      if (film.readyState) film.currentTime = cursor;
      if (music.readyState) music.currentTime = start + cursor;
    }
    function play() {
      setError('');
      setPhase('loading');
      active = true;
      const session = ++generation;
      seek(cursor >= duration - .01 ? 0 : cursor);
      let buffering = true;
      let since = performance.now();
      let lastUpdate = 0;
      function launch(element: HTMLMediaElement) {
        element.play().catch(e => {
          if (session !== generation || e.name === 'AbortError') return;
          fail(e.name === 'NotAllowedError' ? 'Tap Play preview again to enable sound.'
            : 'Couldn’t play both streams. Refresh the preview and try again.');
        });
      }
      function tick(now: number) {
        if (session !== generation) return;
        const time = music.currentTime - start;
        if (film.ended || music.ended || time >= duration) return finish();
        const soundReady = music.readyState >= 3 && !music.seeking;
        const filmReady = film.readyState >= 3 && !film.seeking;
        if (!soundReady || !filmReady) {
          // Hold the other stream during a seek or network stall.
          if (!buffering) {
            buffering = true;
            since = now;
            setPhase('loading');
          }
          if (now - since > 20000) return fail('Preview took too long to load. Try again.');
          if (soundReady && !music.paused) music.pause();
          if (filmReady && !film.paused) film.pause();
        } else {
          if (buffering) {
            if (music.paused) launch(music);
            if (film.paused) launch(film);
            buffering = false;
            setPhase('playing');
          } else if (music.paused || film.paused) return stop();
          // Use the music clock. Ease small drift out of the picture only.
          const drift = time - film.currentTime;
          if (Math.abs(drift) > .12) film.currentTime = Math.max(0, time);
          const rate = Math.abs(drift) < .024 ? 1 : drift > 0 ? 1.06 : .94;
          if (film.playbackRate !== rate) film.playbackRate = rate;
          if (now - lastUpdate >= 40) {
            progress(time);
            lastUpdate = now;
          }
        }
        frame = requestAnimationFrame(tick);
      }
      // Start both within the same tap for browsers requiring user activation.
      launch(music);
      launch(film);
      frame = requestAnimationFrame(tick);
    }
    function interrupt() {
      resumeAfterScrub = false;
      stop();
    }
    function unavailable() {
      fail('This preview is unavailable. Refresh it to get new playback links.');
    }
    for (const media of [film, music]) {
      media.addEventListener('ended', finish, { signal });
      media.addEventListener('error', unavailable, { signal });
      media.addEventListener('loadedmetadata', () => {
        media.currentTime = cursor + (media === music ? start : 0);
      }, { signal });
    }
    document.addEventListener('visibilitychange', () => { if (document.hidden) interrupt(); }, { signal });
    window.addEventListener('pagehide', interrupt, { signal });
    setError('');
    setPhase('idle');
    seek(0);
    if (film.error || music.error) unavailable();
    controls.current = {
      toggle() { if (active) stop(); else play(); },
      scrub() { resumeAfterScrub = active; stop(); },
      seek(time) {
        const resume = active;
        if (resume) stop();
        seek(time);
        if (resume && cursor < duration) play();
      },
      release() {
        if (resumeAfterScrub && cursor < duration) play();
        resumeAfterScrub = false;
      },
    };
    return () => {
      controller.abort();
      controls.current = null;
      generation++;
      cancelAnimationFrame(frame);
      music.pause();
      film.pause();
      film.playbackRate = 1;
    };
  }, [videoUrl, audioUrl, start, duration]);

  return (
    <div className="space-y-2">
      <video ref={video} src={videoUrl} muted playsInline preload="auto" disablePictureInPicture
        className="mx-auto block aspect-[9/16] h-[min(47dvh,500px)] max-w-full rounded-xl bg-black object-contain"
        aria-label="Beat-synced Reel preview" />
      <audio ref={audio} src={audioUrl} preload="auto" />
      <div className="flex items-center gap-2 text-xs tabular-nums">
        <span>{clock(position)}</span>
        <input type="range" min={0} max={duration} step="any" value={position}
          aria-label="Preview position" aria-valuetext={clock(position)}
          className="h-9 min-w-0 flex-1 touch-none accent-[var(--accent)]"
          onPointerDown={e => { e.currentTarget.setPointerCapture(e.pointerId); controls.current?.scrub(); }}
          onLostPointerCapture={() => controls.current?.release()}
          onChange={e => controls.current?.seek(e.currentTarget.valueAsNumber)} />
        <span>{clock(duration)}</span>
      </div>
      <button type="button" className="cockpit-btn-primary min-h-11 w-full" onClick={() => controls.current?.toggle()}>
        {phase === 'playing' ? 'Pause' : phase === 'loading' ? 'Buffering… Cancel'
          : phase === 'ended' ? 'Replay' : 'Play preview'}
      </button>
      {error && !onError && <p role="alert" className="text-sm text-[var(--warn)]">{error}</p>}
    </div>
  );
}
