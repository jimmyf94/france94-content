import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { SupabaseClient } from '@supabase/supabase-js';
import ffmpegStatic from 'ffmpeg-static';
import { validReelId } from '../weekly-reels';
import { analyzeBeats, type BeatAnalysis } from './beats';
import { getInstagramAudio, mediaUrl } from './instagram';
import { retimeVideo } from './retime';
import { syncCuts, weeklyCuts } from './sync-cuts';
import { MusicError } from './types';

const run = promisify(execFile);
const sampleRate = 12000;
const bytesLimit = 24 * 1024 * 1024;
type Reel = { id: string; attempts: number; status: string; duration_seconds: number; photo_count: number };

// Only fetch a fresh URL from Graph. Never pass a request URL or a network
// protocol to FFmpeg. Even CDN redirects must stay on the media allowlist.
async function previewBytes(url: string) {
  const signal = AbortSignal.timeout(12_000);
  for (let i = 0; i < 3 && mediaUrl(url); i++) {
    const res = await fetch(url, { signal, redirect: 'manual', cache: 'no-store' });
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel();
      url = new URL(res.headers.get('location') ?? '', url).href;
      continue;
    }
    if (!res.ok || !res.body || Number(res.headers.get('content-length')) > bytesLimit) {
      await res.body?.cancel();
      break;
    }
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let length = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, length);
      if ((length += value.byteLength) > bytesLimit) {
        await reader.cancel();
        throw new Error('Large preview');
      }
      chunks.push(value);
    }
  }
  throw new Error('No preview');
}

async function decode(url: string) {
  const dir = await mkdtemp(join(tmpdir(), 'f94-beats-'));
  try {
    const input = join(dir, 'preview');
    await writeFile(input, await previewBytes(url));
    const { stdout } = await run(process.env.FFMPEG_PATH?.trim() || ffmpegStatic || 'ffmpeg', [
      '-nostdin', '-loglevel', 'error', '-threads', '1', '-protocol_whitelist', 'file',
      '-format_whitelist', 'mov,mp4,m4a,3gp,3g2,mj2,mp3,aac,ogg,wav,flac,matroska,webm',
      '-i', input, '-map', '0:a:0', '-vn', '-t', '600', '-ac', '1', '-ar', String(sampleRate), '-f', 'f32le', 'pipe:1',
    ], { timeout: 12_000, killSignal: 'SIGKILL', encoding: 'buffer', maxBuffer: 601 * sampleRate * 4 });
    return new Float32Array(stdout.buffer, stdout.byteOffset, stdout.byteLength / 4);
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
}

// An opening accent and a consistently energetic passage suit the short sports montage.
function suggest(grid: BeatAnalysis, seconds: number) {
  const { waveform, duration, bpm, phase } = grid;
  let best = -1, start = 0;
  const scale = waveform.length / duration;
  for (let t = phase; t + seconds <= duration; t += 60 / bpm) {
    const from = Math.floor(t * scale);
    const segment = waveform.slice(from, Math.ceil((t + seconds) * scale));
    const mean = segment.reduce((sum, n) => sum + n, 0) / segment.length;
    const accent = segment[0] - (waveform[from - 1] ?? segment[0]);
    const score = mean + .15 * accent;
    if (score > best) { start = t; best = score; }
  }
  return Math.floor(start * 1000);
}

export async function planBeatEdit(reel: Reel, audioId: string, cueMs?: number) {
  const frames = Math.round(Number(reel.duration_seconds) * 30);
  const duration = frames / 30;
  let original: number[];
  try {
    if (reel.status !== 'ready' || reel.photo_count !== 0 || !validReelId(reel.id) ||
        !Number.isSafeInteger(reel.attempts) || reel.attempts < 1) throw new Error();
    original = weeklyCuts(frames);
  } catch {
    throw new MusicError('invalid', 'Choose a current video-only weekly Reel with the Classic recap.');
  }
  const track = await getInstagramAudio(audioId);
  if (!track.previewUrl) throw new MusicError('invalid', 'Choose a track with a playable Studio preview.');
  let samples: Float32Array;
  try { samples = await decode(track.previewUrl); }
  catch { throw new MusicError('unavailable', 'Couldn’t read this Instagram preview. Refresh or try another track.'); }
  const grid = analyzeBeats(samples, sampleRate);
  const maxMs = Math.floor((grid.duration - duration) * 1000);
  if (maxMs < 0) throw new MusicError('invalid', 'This Instagram preview is shorter than the Reel. Choose a longer track.');
  if (!grid.waveform.some(n => n > .001)) throw new MusicError('invalid', 'This preview has no audible beat.');
  const suggestedMs = suggest(grid, duration);
  const start = cueMs ?? suggestedMs;
  if (!Number.isSafeInteger(start) || start < 0 || start > maxMs) {
    throw new MusicError('invalid', 'Choose a passage long enough for the entire Reel.');
  }
  // Favor the local pulse for a track with tempo changes, and use the whole
  // song for quiet breaks where the excerpt alone has a less reliable grid.
  const at = Math.round(start * sampleRate / 1000);
  const local = analyzeBeats(samples.subarray(at, at + frames * (sampleRate / 30)), sampleRate);
  const useLocal = local.confidence > Math.max(.25, grid.confidence + .08);
  const { bpm, phase, confidence } = useLocal ? local : grid;
  const target = syncCuts(original, frames, { bpm, phase, start: useLocal ? 0 : start / 1000 });
  const result = {
    cueMs: start, suggestedMs, maxMs, duration, trackSeconds: grid.duration,
    waveform: grid.waveform, bpm, confidence, audioUrl: track.previewUrl, openUrl: track.openUrl,
    title: track.title, artist: track.artist, cuts: target.length, moved: target.filter((t, i) => t !== original[i]).length,
  };
  return { original, target, frames, result };
}

export type BeatPreview = Awaited<ReturnType<typeof planBeatEdit>>['result'] & {
  videoUrl?: string; downloadUrl?: string; filename?: string;
};

// Cache the silent picture by frame map. No track, signed URL or reviewer goes into storage.
export async function renderBeatEdit(db: SupabaseClient, reel: Reel, plan: Awaited<ReturnType<typeof planBeatEdit>>) {
  const { target, original, frames } = plan;
  const version = reel.id + '-' + reel.attempts;
  const hash = createHash('sha256').update(JSON.stringify([1, original, target, frames])).digest('hex').slice(0, 24);
  const folder = 'sync/' + reel.id;
  const file = reel.attempts + '-' + hash + '.mp4';
  const path = folder + '/' + file;
  const bucket = db.storage.from('weekly-reels');
  try {
    if ((await bucket.exists(path)).data) return path;
    const source = await bucket.download(version + '.mp4', {}, { cache: 'no-store', signal: AbortSignal.timeout(20_000) });
    if (source.error || !source.data.size || source.data.size > 50 * 1024 * 1024) throw new Error();
    const mp4 = await retimeVideo(Buffer.from(await source.data.arrayBuffer()), original, target, frames);
    const upload = await bucket.upload(path, mp4, { upsert: false, contentType: 'video/mp4', cacheControl: '0' });
    if (upload.error && !(await bucket.exists(path)).data) throw new Error();
    // Bound the cache per week, keeping old renders until their review links expire.
    const { data } = await bucket.list(folder, { limit: 100, sortBy: { column: 'created_at', order: 'desc' } });
    const stale = data?.slice(3).filter(o => /^\d+-[a-f0-9]{24}\.mp4$/.test(o.name) &&
      o.name !== file && !!o.created_at && Date.parse(o.created_at) < Date.now() - 3_600_000);
    if (stale?.length) await bucket.remove(stale.map(o => folder + '/' + o.name));
    return path;
  } catch {
    throw new MusicError('unavailable', 'Studio couldn’t render the synced video. Retry the preview.');
  }
}
