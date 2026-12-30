import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { renderCaption } from '../reel-caption.js';
import { gradientStrip } from '../reel-gradient.js';
import { fontUrl, isCustomFont } from '../reel-font-catalog.js';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import sharp from 'sharp';
import {
  parseTimeline, projectTimelineLayers, timelineAssetIds, timelineFrames,
  type ReelTimeline, type TimelineClip, type TimelineOverlay,
} from '../reel-timeline.js';
import {
  progressForDownload, progressForEncode, progressForStage, type ReelRenderProgressPatch,
} from '../reel-render-progress.js';
import { probeVideo, withTempDir } from '../video-preprocess.js';
import { resolveFfmpegBin } from './render-reel.js';

const run = promisify(execFile);
const fps = 30;
const sampleRate = 48000;
const samplesPerFrame = sampleRate / fps;
const width = 1080;
const height = 1920;
const seconds = (frames: number) => (frames / fps).toFixed(8);
const wasm = () => readFile(createRequire(import.meta.url).resolve('@resvg/resvg-wasm/index_bg.wasm'));

async function positionedImage(file: string, box: NonNullable<TimelineOverlay['imageBox']>) {
  // Match object-fit:contain in a centred, box.width × 1920 preview area.
  // Expand to the full frame only after resizing and clipping the image.
  const { data, info } = await sharp(file).autoOrient().resize(box.width, height, { fit: 'inside' })
    .toColourspace('srgb').ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  // Keep the last pixel when a very thin image straddles the frame edge.
  const x = Math.min(width - 1, Math.round(box.x - info.width / 2));
  const y = Math.min(height - 1, Math.round(box.y - info.height / 2));
  const left = Math.max(0, x), top = Math.max(0, y);
  const right = Math.min(width, x + info.width), bottom = Math.min(height, y + info.height);
  return sharp(data, { raw: { width: info.width, height: info.height, channels: 4 } })
    .extract({ left: left - x, top: top - y, width: right - left, height: bottom - top })
    .linear([1, 1, 1, box.opacity], [0, 0, 0, 0])
    .extend({ left, top, right: width - right, bottom: height - bottom, background: '#00000000' })
    .png().toBuffer();
}

function layerWriter(input: TimelineInput, dir: string, source: Sources) {
  const fonts = new Map<string, Buffer>();
  const images = new Map<string, { file: string; top: number }>();
  async function rasterize(cue: TimelineOverlay) {
    if (cue.kind === 'gradient') {
      const strip = gradientStrip(cue.gradient);
      const png = await sharp(Buffer.from(strip.pixels), { raw: {
        width: strip.width, height: strip.height, channels: 4,
      } }).resize(width, height, { fit: 'fill', kernel: 'nearest' }).png().toBuffer();
      return { png, top: 0 };
    }
    if (cue.kind === 'graphic' && cue.assetId && cue.imageBox) {
      return { png: await positionedImage(source(cue.assetId).original!, cue.imageBox), top: 0 };
    }
    const id = cue.font ?? 'sans';
    const url = fontUrl(id,cue.weight,cue.italic);
    let bytes = fonts.get(url);
    if (!bytes) {
      if (isCustomFont(id)) {
        if (!input.loadFont) throw new Error('Private font storage is unavailable.');
        bytes = await input.loadFont(id);
      } else {
        bytes = await readFile(new URL('../../../web/public' + url, import.meta.url));
      }
      fonts.set(url, bytes);
    }
    return renderCaption(cue,bytes,wasm);
  }
  return async (cue: TimelineOverlay) => {
    if (cue.kind === 'graphic' && cue.assetId && !cue.imageBox) {
      return { file: source(cue.assetId).graphic!, top: 0 };
    }
    const cached = images.get(cue.id);
    if (cached) return cached;
    const { png, top } = await rasterize(cue);
    const file = path.join(dir,'layer-' + images.size + '.png');
    await writeFile(file,png);
    images.set(cue.id, {file, top});
    return {file, top};
  };
}

type Source = { path: string; graphic?: string; original?: string; probe?: Awaited<ReturnType<typeof probeVideo>> };
type TimelineInput = {
  timeline: ReelTimeline;
  loadAsset: (assetId: string) => Promise<Buffer>;
  loadFont?: (id: string) => Promise<Buffer>;
  onProgress?: (patch: ReelRenderProgressPatch) => void | Promise<void>;
};

async function readSources(input: TimelineInput, dir: string) {
  const { timeline } = input;
  const ids = timelineAssetIds(timeline);
  const stills = new Set(timeline.clips.filter(c => c.kind === 'image').map(c => c.assetId));
  const overlays = timeline.clips.flatMap(c => c.overlays);
  const graphics = new Set(overlays.filter(o => !o.imageBox).map(o => o.assetId));
  const positioned = new Set(overlays.filter(o => o.imageBox).map(o => o.assetId));
  const sources = new Map<string, Source>();
  // Only keep one Drive response in memory at a time. Repeated/split shots
  // share their source on disk but seek and trim independently.
  for (const [i, id] of ids.entries()) {
    await input.onProgress?.(progressForDownload(i + 1, ids.length));
    const data = await input.loadAsset(id);
    const base = path.join(dir, 'asset-' + i);
    if (stills.has(id) || graphics.has(id) || positioned.has(id)) {
      // One photo may be used simultaneously as full-screen footage, a
      // legacy full-frame graphic and a separately positioned image.
      const image: Source = { path: base + '.png' };
      if (stills.has(id)) {
        await sharp(data).autoOrient().resize(width, height, { fit: 'cover' }).png().toFile(image.path);
      }
      if (graphics.has(id)) {
        image.graphic = base + '-graphic.png';
        await sharp(data).autoOrient().resize(width, height, { fit: 'fill' }).png().toFile(image.graphic);
      }
      if (positioned.has(id)) {
        image.original = base + '-original';
        await writeFile(image.original, data);
      }
      sources.set(id, image);
    } else {
      await writeFile(base, data);
      sources.set(id, { path: base, probe: await probeVideo(base) });
    }
  }
  return (id: string) => {
    const source = sources.get(id);
    if (!source) throw new Error('Unresolved timeline media');
    return source;
  };
}

type Sources = Awaited<ReturnType<typeof readSources>>;
const ff = (bin: string, dir: string, args: string[]) => run(bin, [
  '-nostdin', '-y', '-hide_banner', '-loglevel', 'error', '-filter_complex_threads', '3', ...args,
], { cwd: dir, timeout: 240_000 });

async function shot(
  bin: string, dir: string, source: Sources, clip: TimelineClip, index: number, layer: ReturnType<typeof layerWriter>,
): Promise<string> {
  const input = source(clip.assetId);
  const frames = clip.outFrame - clip.inFrame;
  const still = clip.kind === 'image';
  // A 30 fps cut can land between two camera frames. Seek with preroll,
  // resample on the editor clock, then trim video and audio together. An
  // exact input seek would discard the currently visible frame at 24/25 fps.
  const lead = still ? 0 : Math.min(fps, clip.inFrame);
  const stop = lead + frames;
  const streams = input.probe?.raw.streams as { codec_type: string; color_transfer?: string }[] | undefined;
  const video = streams?.find(v => v.codec_type === 'video');
  if (!still && (!video || (input.probe?.durationSeconds ?? 0) * fps + 2 < clip.outFrame)) {
    throw new Error('Missing or insufficient footage at shot ' + (index + 1));
  }
  const args = ['-threads', '3', '-protocol_whitelist', 'file'];
  if (still) args.push('-framerate', String(fps));
  else args.push('-ss', seconds(clip.inFrame - lead), '-t', seconds(stop + 2));
  args.push('-i', input.path);
  const hdr = video?.color_transfer === 'arib-std-b67' || video?.color_transfer === 'smpte2084';
  const scale = hdr
    ? 'scale=1080:1920,zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=hable,zscale=t=bt709:m=bt709:r=tv'
    : 'scale=1080:1920:out_range=tv:out_color_matrix=bt709';
  const graph = [
    '[0:V:0]fps=30:start_time=0:round=up:eof_action=pass,' +
      'tpad=stop_mode=clone:stop=' + (still ? frames : 2) + ',trim=start_frame=' + lead +
      ':end_frame=' + stop + ',setpts=PTS-STARTPTS,' +
      "crop='min(iw,ih*9/16/sar)':'min(ih,iw*sar*16/9)'," + scale + ',setsar=1,format=yuv420p[v0]',
  ];
  for (const [j, cue] of clip.overlays.entries()) {
    const { file, top } = await layer(cue);
    args.push('-threads', '1', '-protocol_whitelist', 'file', '-i', file);
    graph.push('[' + (j + 1) + ':v]scale=iw:ih:out_color_matrix=bt709:out_range=tv,format=yuva420p[layer' + j + ']');
    // The overlay filter's coordinate counter starts at 1 but enable starts
    // at 0. Use the local timestamp and round to the nearest 4:2:0 pixel pair.
    const y = cue.kind === 'graphic' && !cue.imageBox && cue.enterFrames
      ? '2*round(4.73*max(0,' + (cue.start + cue.enterFrames) + '-30*t)/2)' : String(top);
    graph.push('[v' + j + '][layer' + j + "]overlay=0:'" + y + "':enable='gte(n," + cue.start +
      ')*lt(n,' + cue.end + ")'[v" + (j + 1) + ']');
  }
  graph.push('[v' + clip.overlays.length + ']sidedata=mode=delete:type=DISPLAYMATRIX[vout]');
  const track = input.probe?.hasAudio && clip.volume > 0
    ? '[0:a:0]aresample=48000:first_pts=0,aformat=channel_layouts=stereo,volume=' + clip.volume + ',apad'
    : 'anullsrc=r=48000:cl=stereo';
  graph.push(track + ',atrim=start_sample=' + samplesPerFrame * lead + ':end_sample=' +
    samplesPerFrame * stop + ',asetpts=N/SR/TB[aout]');

  // PCM and a 30 kHz timebase avoid adding encoder priming at every edit.
  const name = 'shot-' + index + '.mov';
  await ff(bin, dir, [...args, '-filter_complex', graph.join(';'),
    '-map', '[vout]', '-map', '[aout]', '-map_metadata', '-1', '-map_metadata:s', '-1', '-map_chapters', '-1',
    '-c:v', 'libx264', '-preset', 'veryfast', '-threads', '4', '-crf', '20', '-maxrate', '7500k', '-bufsize', '12M',
    '-bf', '0', '-pix_fmt', 'yuv420p', '-r', '30', '-video_track_timescale', '30000',
    '-colorspace', 'bt709', '-color_range', 'tv', '-color_primaries', 'bt709', '-color_trc', 'bt709',
    '-c:a', 'pcm_s16le', '-ar', String(sampleRate), '-ac', '2', name]);
  return name;
}

async function assemble(
  bin: string, dir: string, timeline: ReelTimeline, source: Sources, files: string[],
): Promise<string> {
  await writeFile(path.join(dir, 'cuts.txt'), files.map(f => 'file ' + f).join('\n') + '\n');
  const args = ['-protocol_whitelist', 'file', '-f', 'concat', '-safe', '1', '-i', 'cuts.txt'];
  const graph = ['[0:a:0]asetpts=N/SR/TB[base]'];
  const inputs = ['[base]'];
  for (const track of timeline.audio) {
    if (!track.volume) continue;
    const asset = source(track.assetId);
    if (!asset.probe?.hasAudio) throw new Error('Missing audio for ' + track.name);
    const i = inputs.length;
    const samples = samplesPerFrame * (track.end - track.start);
    args.push('-protocol_whitelist', 'file', '-ss', seconds(track.inFrame),
      '-t', seconds(track.end - track.start), '-i', asset.path);
    graph.push('[' + i + ':a:0]aresample=48000,aformat=channel_layouts=stereo,atrim=end_sample=' +
      samples + ',asetpts=N/SR/TB,volume=' + track.volume + ',adelay=' +
      samplesPerFrame * track.start + 'S:all=1[a' + i + ']');
    inputs.push('[a' + i + ']');
  }
  const mix = inputs.length > 1
    ? 'amix=inputs=' + inputs.length + ':normalize=0:duration=first,alimiter=limit=0.98:level=0:latency=1,'
    : '';
  graph.push(inputs.join('') + mix + 'apad,atrim=end_sample=' + timelineFrames(timeline) * samplesPerFrame + '[out]');
  const out = path.join(dir, 'timeline.mp4');
  await ff(bin, dir, [...args, '-filter_complex', graph.join(';'), '-map', '0:v:0', '-map', '[out]',
    '-map_metadata', '-1', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '160k', '-ar', String(sampleRate),
    '-ac', '2', '-movflags', '+faststart', out]);
  return out;
}

/** Render the same frame windows as the Studio player, without a legacy outro or clip cap. */
export async function renderTimeline(input: TimelineInput) {
  const timeline = projectTimelineLayers(parseTimeline(input.timeline));
  const { bin } = resolveFfmpegBin(false);
  return withTempDir('fr94-timeline-', async dir => {
    const source = await readSources({ ...input, timeline }, dir);
    const files: string[] = [];
    const layer = layerWriter(input,dir,source);
    for (const [i, clip] of timeline.clips.entries()) {
      files.push(await shot(bin, dir, source, clip, i, layer));
      await input.onProgress?.(progressForEncode(i + 1, timeline.clips.length));
    }
    await input.onProgress?.(progressForStage('concat'));
    const out = await assemble(bin, dir, timeline, source, files);
    const check = await probeVideo(out);
    const [video] = check.raw.streams as { nb_frames?: string; side_data_list?: { rotation?: number }[] }[];
    if (check.width !== width || check.height !== height || !check.hasAudio ||
        video.side_data_list?.some(d => d.rotation) || Number(video.nb_frames) !== timelineFrames(timeline)) {
      throw new Error('Incomplete timeline render. Check clip duration or orientation.');
    }
    await input.onProgress?.(progressForStage('thumbnail'));
    await ff(bin, dir, ['-i', out, '-frames:v', '1', '-q:v', '3', 'poster.jpg']);
    return {
      mp4: await readFile(out),
      thumbnailJpeg: await readFile(path.join(dir, 'poster.jpg')),
      durationSec: check.durationSeconds,
      log: {
        target: '1080x1920', segments: timeline.clips.length, audio_tracks: timeline.audio.length,
        duration_seconds: check.durationSeconds, has_audio: true, frames: timelineFrames(timeline),
      },
    };
  });
}
