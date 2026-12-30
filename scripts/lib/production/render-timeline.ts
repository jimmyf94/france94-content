import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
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
const transparent = { width, height, channels: 4 as const, background: '#00000000' };

// Liberation fonts on the Linux worker share the metrics of the browser's
// Arial, Times New Roman and Courier New. Use actual installed family names
// so Pango and librsvg choose the same face when measuring and painting.
function titleFont(mac: string, liberation: string, dejavu: string, fallback: string) {
  const libFile = 'Liberation' + liberation + '-Bold.ttf';
  return [
    { family: mac, file: '/System/Library/Fonts/Supplemental/' + mac + ' Bold.ttf' },
    ...['liberation2', 'liberation'].map(dir => ({
      family: 'Liberation ' + liberation, file: '/usr/share/fonts/truetype/' + dir + '/' + libFile,
    })),
    { family: dejavu, file: '/usr/share/fonts/truetype/dejavu/' + dejavu.replaceAll(' ', '') + '-Bold.ttf' },
  ].find(f => existsSync(f.file)) ?? { family: fallback, file: undefined };
}
const sans = titleFont('Arial', 'Sans', 'DejaVu Sans', 'sans-serif');
const fonts = {
  sans, condensed: sans,
  serif: titleFont('Times New Roman', 'Serif', 'DejaVu Serif', 'serif'),
  mono: titleFont('Courier New', 'Mono', 'DejaVu Sans Mono', 'monospace'),
};

// All markup attributes are allowlisted enum values or validated colors and
// numbers. The text is a literal XML text node, never an FFmpeg expression.
async function textLayer(cue: TimelineOverlay): Promise<Buffer> {
  const { family, file } = fonts[cue.font ?? 'sans'];
  const squeeze = cue.font === 'condensed' ? 0.75 : 1;
  const rows = cue.text.replace(/[^\t\n\x20-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, '').split('\n');
  const lines = rows.map(s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'));
  // Measuring between two markers includes spaces and side bearings, like
  // canvas.measureText. Bound the shaping surface for very long unbroken lines.
  const sample = Math.min(128, Math.floor(12000 / Math.max(1, ...rows.map(s => s.length))));
  const measure = async (s: string) => (await sharp({ text: {
    text: `<span font_family="${family}">|${s}|</span>`,
    font: family + ' Bold ' + sample, fontfile: file, dpi: 72,
  } }).metadata()).width;
  const [markers, ...widths] = await Promise.all(['', ...lines].map(measure));
  const ems = Math.max(1, Math.max(...widths) - markers) * squeeze / sample;
  const size = Math.min(cue.size, 920 / ems);
  const leading = size * 1.16;
  const stroke = cue.outline ? cue.outlineWidth ?? 4 : 0;
  const svg = (body: string) => Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${body}</svg>`,
  );
  const text = lines.map((s, i) => {
    const y = cue.y + (i - (lines.length - 1) / 2) * leading + size * 0.34;
    return `<text x="0" y="${y}" xml:space="preserve">${s}</text>`;
  }).join('');
  const border = stroke
    ? `<g stroke="${cue.outline}" stroke-width="${2 * stroke}" stroke-linejoin="round">${text}</g>` : '';
  const ink = await sharp(svg(
    `<g transform="translate(${width / 2},0) scale(${squeeze},1)" text-anchor="middle" fill="${cue.color}"` +
    ` font-family="${family}" font-size="${size}" font-weight="bold">${border}${text}</g>`,
  )).png().toBuffer();
  const shadow = await sharp(ink).linear([0, 0, 0, 0.85], [0, 0, 0, 0]).blur(5).png().toBuffer();
  const layers: sharp.OverlayOptions[] = [];
  if (cue.background) {
    const w = size * ems + 52;
    const h = lines.length * leading + 28;
    layers.push({ input: svg(
      `<rect x="${(width - w) / 2}" y="${cue.y - h / 2}" width="${w}" height="${h}" rx="14"` +
      ` fill="${cue.background}" fill-opacity="${cue.backgroundOpacity ?? 0.8}"/>`,
    ) });
  }
  layers.push({ input: shadow, top: 4, left: 0 }, { input: ink });
  return sharp({ create: transparent }).composite(layers).png().toBuffer();
}

type Source = { path: string; probe?: Awaited<ReturnType<typeof probeVideo>> };
type TimelineInput = {
  timeline: ReelTimeline;
  loadAsset: (assetId: string) => Promise<Buffer>;
  onProgress?: (patch: ReelRenderProgressPatch) => void | Promise<void>;
};

async function readSources(input: TimelineInput, dir: string) {
  const { timeline } = input;
  const ids = timelineAssetIds(timeline);
  const stills = new Set(timeline.clips.filter(c => c.kind === 'image').map(c => c.assetId));
  const graphics = new Set(timeline.clips.flatMap(c => c.overlays.map(o => o.assetId).filter(Boolean)));
  const sources = new Map<string, Source>();
  // Only keep one Drive response in memory at a time. Repeated/split shots
  // share their source on disk but seek and trim independently.
  for (const [i, id] of ids.entries()) {
    await input.onProgress?.(progressForDownload(i + 1, ids.length));
    const data = await input.loadAsset(id);
    const base = path.join(dir, 'asset-' + i);
    if (stills.has(id) || graphics.has(id)) {
      const file = base + '.png';
      await sharp(data).autoOrient().resize(width, height, {
        fit: graphics.has(id) ? 'fill' : 'cover',
      }).png().toFile(file);
      sources.set(id, { path: file });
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
  bin: string, dir: string, source: Sources, clip: TimelineClip, index: number, titles: Map<string, string>,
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
    let file: string;
    if (cue.kind === 'graphic' && cue.assetId) {
      file = source(cue.assetId).path;
    } else {
      // One layer crossing multiple cuts needs only one rasterization.
      const cached = titles.get(cue.id);
      file = cached ?? path.join(dir, 'text-' + index + '-' + j + '.png');
      if (!cached) {
        await writeFile(file, await textLayer(cue));
        titles.set(cue.id, file);
      }
    }
    args.push('-threads', '1', '-protocol_whitelist', 'file', '-i', file);
    graph.push('[' + (j + 1) + ':v]format=yuva420p[layer' + j + ']');
    // The overlay filter's coordinate counter starts at 1 but enable starts
    // at 0. Use the local timestamp and round to the nearest 4:2:0 pixel pair.
    const y = cue.kind === 'graphic' && cue.enterFrames
      ? '2*round(4.73*max(0,' + (cue.start + cue.enterFrames) + '-30*t)/2)' : '0';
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
    const titles = new Map<string, string>();
    for (const [i, clip] of timeline.clips.entries()) {
      files.push(await shot(bin, dir, source, clip, i, titles));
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
