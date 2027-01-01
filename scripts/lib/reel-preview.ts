import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import ffmpegStatic from 'ffmpeg-static';
import { probeVideo } from './video-preprocess.js';
import { PREVIEW_PREFIX, previewObjectPath, MAX_SOURCE_SECONDS } from './reel-preview-path.js';
import { parseTimeline, timelineAssetIds, timelineFrames, type ReelTimeline } from './reel-timeline.js';

const MiB = 1024 * 1024;
export const MAX_SOURCE_BYTES = 500 * MiB;
const MAX_PREVIEW_BYTES = 45 * MiB;
export const MAX_PER_RUN = 40;
export type Source = {
  id: string; mime_type: string; checksum: string | null; drive_file_id: string;
  duration_seconds: number | null; file_size: number | null; thumbnail_path: string | null;
};
export type PreviewTarget = {
  source: Source; path: string; mime: 'video/webm' | 'video/mp4' | 'audio/mp4';
  poster: boolean; posterOnly: boolean;
};

// The drafts are already ordered most recently edited first. Repeated cuts
// and overlays of the same original share one complete, seekable proxy.
export function draftTimelines(rows: { reel_instructions?: { timeline?: unknown } | null }[]) {
  const timelines: ReelTimeline[] = [];
  for (const row of rows) {
    try {
      timelines.push(parseTimeline(row.reel_instructions?.timeline));
    } catch { /* A legacy or damaged draft must not block other previews. */ }
  }
  return timelines;
}

export function missingPreviews(ids: string[], assets: Source[], existing: Set<string>) {
  const byId = new Map(assets.map(a => [a.id, a]));
  const result: PreviewTarget[] = [];
  const backfill: PreviewTarget[] = [];
  for (const id of new Set(ids)) {
    const source = byId.get(id);
    if (!source || Number(source.file_size) > MAX_SOURCE_BYTES ||
        Number(source.duration_seconds) > MAX_SOURCE_SECONDS) continue;
    const path = previewObjectPath(source);
    if (!path) continue;
    const name = path.slice(PREVIEW_PREFIX.length + 1);
    const mime = path.endsWith('.m4a') ? 'audio/mp4' : path.endsWith('.webm') ? 'video/webm' : 'video/mp4';
    const poster = mime !== 'audio/mp4' && !source.thumbnail_path?.trim() && !existing.has(name + '.jpg');
    const posterOnly = existing.has(name);
    if (posterOnly && !poster) continue;
    (posterOnly ? backfill : result).push({ source, path, mime, poster, posterOnly });
    if (result.length >= MAX_PER_RUN) break;
  }
  return result.concat(backfill).slice(0, MAX_PER_RUN);
}

const bin = process.env.FFMPEG_PATH?.trim() || (typeof ffmpegStatic === 'string' ? ffmpegStatic : 'ffmpeg');
const run = promisify(execFile);
const common = ['-v', 'error', '-nostdin', '-threads', '2', '-max_pixels', String(8192 * 4608), '-protocol_whitelist', 'file'];

export async function encodePoster(preview: string) {
  const { durationSeconds } = await probeVideo(preview);
  const at = Math.max(0, (durationSeconds ?? 0) * 0.2 - 1 / 30);
  const { stdout } = await run(bin, [...common, '-ss', String(at), '-i', preview, '-map', '0:V:0',
    '-map_metadata', '-1', '-frames:v', '1', '-vf', 'scale=240:320:force_original_aspect_ratio=decrease',
    '-q:v', '5', '-c:v', 'mjpeg', '-f', 'image2pipe', 'pipe:1'], { timeout: 15_000, encoding: 'buffer' });
  if (!stdout.length) throw new Error('Empty poster');
  return stdout;
}

// Inputs are normalized CFR 30 fps proxies. Trimming decoded frames avoids
// rounding short cuts to the nearest keyframe, including repeated sources.
export async function encodeBasePreview(timeline: ReelTimeline, files: Map<string, string>, dir: string) {
  const output = join(dir, 'base.mp4');
  const args = ['-v', 'error', '-nostdin', '-filter_complex_threads', '2'];
  const filters = timeline.clips.map((clip, i) => {
    const file = files.get(clip.assetId);
    if (!file) throw new Error('Missing input');
    args.push('-protocol_whitelist', 'file', '-threads', '1', '-an', '-i', file);
    return '[' + i + ':v]trim=start_frame=' + clip.inFrame + ':end_frame=' + clip.outFrame +
      ',setpts=PTS-STARTPTS,scale=540:960:force_original_aspect_ratio=increase,crop=540:960,setsar=1[v' + i + ']';
  });
  const concat = timeline.clips.map((_, i) => '[v' + i + ']').join('') +
    'concat=n=' + timeline.clips.length + ':v=1:a=0,setpts=N/(30*TB)[out]';
  await run(bin, [...args, '-filter_complex', [...filters, concat].join(';'), '-map', '[out]',
    '-an', '-map_metadata', '-1', '-map_chapters', '-1', '-threads', '2', '-r', '30',
    '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-crf', '22',
    '-x264-params', 'colorprim=bt709:transfer=bt709:colormatrix=bt709', '-g', '15', '-bf', '0',
    '-maxrate', '1400k', '-bufsize', '2800k', '-movflags', '+faststart', '-fs', String(MAX_PREVIEW_BYTES), output],
    { timeout: 100_000, killSignal: 'SIGKILL' });
  const probe = await probeVideo(output);
  const stream = (probe.raw.streams as { nb_frames?: string }[])[0];
  if (probe.hasAudio || Number(stream?.nb_frames) !== timelineFrames(timeline) ||
      (await stat(output)).size >= MAX_PREVIEW_BYTES) throw new Error('Incomplete base preview');
  return output;
}

type Stream = {
  codec_name?: string; codec_type?: string; color_transfer?: string; pix_fmt?: string;
  tags?: { alpha_mode?: string; ALPHA_MODE?: string }; disposition?: { attached_pic?: number };
};

// Validate an actual alpha plane with the same decoder as the renderer.
// Merely finding alpha_mode on the container does not establish transparency.
async function checkAlpha(input: string, decoder: string) {
  const { stdout } = await run(bin, [...common, '-c:v', decoder, '-i', input, '-map', '0:V:0',
    '-frames:v', '1', '-vf', 'alphaextract,scale=16:16', '-pix_fmt', 'gray', '-f', 'rawvideo', 'pipe:1'],
    { timeout: 15_000, encoding: 'buffer' });
  if (stdout.length !== 256) throw new Error('No alpha channel');
  return stdout.some(v => v < 245);
}

// Scale without cropping or padding. Transform and fit are applied later in
// Studio. Match the renderer's HDR-to-SDR mapping and frame sampling.
function videoFilter(webm: boolean, hdr: boolean, alpha: boolean, long: boolean) {
  const fps = 'fps=30:start_time=0:round=' + (webm ? 'near' : 'up') + ':eof_action=pass';
  const [w,h] = long ? [360,640] : [540,960];
  const scale = "scale='max(2,2*round(min("+w+",min("+h+",ih)*dar)/2))':'max(2,2*round(min(min("+h+",ih),"+w+"/dar)/2))'";
  const colour = hdr
    ? ',zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=hable,zscale=t=bt709:m=bt709:r=tv'
    : ':out_range=tv:out_color_matrix=bt709';
  return [fps, scale + colour, 'setsar=1', alpha ? 'format=yuva420p' : 'format=yuv420p'].join(',');
}

export async function encodePreview(input: string, directory: string, mime: PreviewTarget['mime'], timeoutMs=240_000) {
  const webm = mime === 'video/webm', audio = mime === 'audio/mp4';
  const output = join(directory, audio ? 'preview.m4a' : webm ? 'preview.webm' : 'preview.mp4');
  const source = await probeVideo(input);
  const seconds = source.durationSeconds;
  if (!seconds || seconds <= 0 || seconds > MAX_SOURCE_SECONDS) return null;
  const video = (source.raw.streams as Stream[]).find(s => s.codec_type === 'video' && !s.disposition?.attached_pic);
  if (audio ? !source.hasAudio : !video) return null;
  const hdr = video?.color_transfer === 'smpte2084' || video?.color_transfer === 'arib-std-b67';
  const args = [...common];
  let transparent = false;
  const alpha=webm && (video?.tags?.alpha_mode ?? video?.tags?.ALPHA_MODE)==='1';
  if (alpha) {
    const decoder = video?.codec_name === 'vp9' ? 'libvpx-vp9' : video?.codec_name === 'vp8' ? 'libvpx' : null;
    if (!decoder || hdr) return null;
    transparent = await checkAlpha(input, decoder);
    args.push('-c:v', decoder);
  } else if (!audio && (/^(yuva|rgba|argb|bgra|gbrap)/.test(video?.pix_fmt ?? '') ||
      (video?.tags?.alpha_mode ?? video?.tags?.ALPHA_MODE)==='1')) {
    // Never bake a black background into a transparent MOV.
    return null;
  }
  args.push('-i', input, '-map_metadata', '-1', '-map_chapters', '-1', '-sn', '-dn',
    '-t', String(MAX_SOURCE_SECONDS), '-fs', String(MAX_PREVIEW_BYTES));
  if (!audio) {
    // Leave room for audio and container overhead even on longer recordings.
    const bitrate=Math.min(1100,Math.floor(MAX_PREVIEW_BYTES*8*0.9/seconds/1000)-96);
    args.push('-map', '0:V:0', '-vf', videoFilter(webm, hdr, alpha, bitrate<650), '-threads', '2', '-g', '15',
      '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709');
    if (webm) {
      args.push('-c:v', 'libvpx-vp9', '-auto-alt-ref', '0', '-pix_fmt', alpha?'yuva420p':'yuv420p', '-deadline', 'realtime',
        '-cpu-used', '5', '-b:v', seconds<=120?'0':bitrate+'k', '-crf', '30');
    } else {
      args.push('-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-crf', '24',
        '-x264-params', 'colorprim=bt709:transfer=bt709:colormatrix=bt709',
        '-maxrate', bitrate+'k', '-bufsize', (2*bitrate)+'k', '-bf', '0', '-sc_threshold', '0');
    }
  }
  args.push('-map', '0:a:0?', '-c:a', webm ? 'libopus' : 'aac', '-ac', '2', '-ar', '48000', '-b:a', '96k');
  if (!webm) args.push('-movflags', '+faststart');
  await run(bin, [...args, output], { timeout: timeoutMs, killSignal: 'SIGKILL' });
  const bytes = (await stat(output)).size;
  if (!bytes || bytes >= MAX_PREVIEW_BYTES) return null;
  const result = await probeVideo(output);
  if (!result.durationSeconds || Math.abs(result.durationSeconds - seconds) > 0.1 ||
      source.hasAudio !== result.hasAudio || (!audio && (!result.width || !result.height))) return null;
  if (alpha && (await checkAlpha(output, 'libvpx-vp9')) !== transparent) return null;
  return output;
}
