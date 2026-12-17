import { execFile } from 'node:child_process';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import ffmpegStatic from 'ffmpeg-static';
import { probeVideo, withTempDir } from './video-preprocess.js';
import { renderWeeklyClip } from './weekly-reel-clip.js';
import { weeklyReelPlan, type WeeklyExcerpt, type WeeklyMedia } from './weekly-reel-plan.js';
import { writeWeeklyScore } from './weekly-reel-score.js';

const bin = process.env.FFMPEG_PATH?.trim() || (typeof ffmpegStatic === 'string' ? ffmpegStatic : 'ffmpeg');
const run = promisify(execFile);
const flags = ['-nostdin', '-y', '-loglevel', 'error', '-abort_on', 'empty_output_stream'];
// The default VP9 decoder drops WebM alpha, which would turn the entire final shot black.
const vp9 = ['-threads', '2', '-c:v', 'libvpx-vp9', '-protocol_whitelist', 'file'];

async function stackLength(path: string) {
  const probe = await probeVideo(path);
  const duration = probe.durationSeconds ?? 0;
  if (probe.width !== 1080 || probe.height !== 1920 || duration < 1 || duration > 45) {
    throw new Error('Unexpected weekly animation dimensions or duration');
  }
  // Test decoded pixels instead of trusting a stream tag.
  const { stdout } = await run(bin, [...flags, ...vp9, '-i', path, '-frames:v', '1',
    '-vf', 'alphaextract,scale=108:192:flags=area', '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1'],
  { encoding: 'buffer', timeout: 20_000 });
  if (!stdout.some(v => v < 16) || !stdout.some(v => v > 100)) throw new Error('Missing transparent Stack artwork');
  return Math.round(duration * 30);
}

export type WeeklyCut = {
  mp4: Buffer; seconds: number; assetIds: string[]; videoCount: number; photoCount: number;
};

export async function renderWeeklyReel(
  stack: Buffer, assets: WeeklyMedia[], excerpts: WeeklyExcerpt[], download: (asset: WeeklyMedia) => Promise<Buffer>,
): Promise<WeeklyCut> {
  return withTempDir('fr94-weekly-', async dir => {
    const stackPath = join(dir, 'stack.webm');
    await writeFile(stackPath, stack);
    const stackFrames = await stackLength(stackPath);
    const shots = weeklyReelPlan(assets, excerpts, stackFrames);
    const frames = shots.reduce((total, shot) => total + shot.frames, 0);
    const seconds = frames / 30;
    const start = (frames - stackFrames) / 30;
    const files = new Map<string, string>();
    const list: string[] = [];
    let photos = 0;
    for (const [i, shot] of shots.entries()) {
      const { asset } = shot;
      let path = files.get(asset.id);
      if (!path) {
        path = join(dir, 'source-' + i);
        await writeFile(path, await download(asset));
        files.set(asset.id, path);
        if (asset.media_type === 'image') photos++;
      }
      const filename = 'shot-' + i + '.mp4';
      await renderWeeklyClip({ path, mediaType: asset.media_type, outputPath: join(dir, filename),
        frames: shot.frames, offset: shot.offset, reverseZoom: photos % 2 === 0 });
      list.push('file ' + filename);
    }

    const cuts = join(dir, 'shots.ffconcat');
    const score = join(dir, 'score.wav');
    const output = join(dir, 'weekly.mp4');
    await writeFile(cuts, list.join('\n') + '\n');
    await writeWeeklyScore(score, seconds, start);

    // Reconstruct the animation's variable frame times. Only the lettering casts
    // a shadow, so the transparent areas keep the original colour of the footage.
    const filter = [
      '[0:v]fps=30,setpts=PTS-STARTPTS[base]',
      '[1:v]format=yuva420p,fps=30,setpts=PTS-STARTPTS+' + start + '/TB,split[letters][mask]',
      "[mask]lutyuv=y=16:u=128:v=128,boxblur=lr=0:ar=8:ap=2,lut=a='min(val*2.7,255)'[shadow]",
      '[base][shadow]overlay=0:3:enable=gte(t\\,' + start + ')[shaded]',
      '[shaded][letters]overlay=0:0:enable=gte(t\\,' + start + ')[out]',
    ].join(';');
    await run(bin, [
      ...flags, '-filter_complex_threads', '2', '-threads', '3', '-protocol_whitelist', 'file',
      '-f', 'concat', '-safe', '1', '-i', cuts, ...vp9, '-i', stackPath, '-i', score,
      '-filter_complex', filter, '-map', '[out]', '-map', '2:a:0',
      '-map_metadata', '-1', '-map_metadata:s', '-1', '-map_chapters', '-1',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-threads', '3', '-preset', 'veryfast',
      '-crf', '18', '-maxrate', Math.min(11500, Math.floor(360000 / seconds)) + 'k', '-bufsize', '12M',
      '-r', '30', '-g', '60', '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2',
      '-t', String(seconds), '-movflags', '+faststart', output,
    ], { timeout: 300_000 });
    const check = await probeVideo(output);
    if (!check.hasAudio || check.width !== 1080 || check.height !== 1920 ||
        Math.abs((check.durationSeconds ?? 0) - seconds) > .05 || (await stat(output)).size > 50 * 1024 * 1024) {
      throw new Error('Incomplete weekly Reel');
    }
    return { mp4: await readFile(output), seconds, assetIds: [...files.keys()], videoCount: files.size - photos, photoCount: photos };
  });
}
