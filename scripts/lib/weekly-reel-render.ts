import { execFile } from 'node:child_process';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import ffmpegStatic from 'ffmpeg-static';
import { probeVideo, withTempDir } from './video-preprocess.js';
import { videoPlan, type WeeklyVideo, type WeeklyClip } from './weekly-reel-plan.js';
import { renderVideoShot } from './weekly-reel-video.js';

const bin = process.env.FFMPEG_PATH?.trim() || (typeof ffmpegStatic === 'string' ? ffmpegStatic : 'ffmpeg');
const run = promisify(execFile);
const flags = ['-nostdin', '-y', '-loglevel', 'error', '-abort_on', 'empty_output_stream'];
// The default VP9 decoder drops the transparency on the recap WebM.
const vp9 = ['-threads', '2', '-c:v', 'libvpx-vp9', '-protocol_whitelist', 'file'];

async function recapLength(path: string) {
  const probe = await probeVideo(path);
  const duration = probe.durationSeconds ?? 0;
  if (probe.width !== 1080 || probe.height !== 1920 ||
      !Number.isFinite(duration) || duration < 1 || duration > 45) {
    throw new Error('Unexpected weekly animation dimensions or duration');
  }
  const { stdout } = await run(bin, [...flags, ...vp9, '-i', path, '-frames:v', '1',
    '-vf', 'alphaextract,scale=108:192:flags=area', '-f', 'rawvideo', '-pix_fmt', 'gray', 'pipe:1'],
  { encoding: 'buffer', timeout: 20_000 });
  if (!stdout.some(v => v < 16) || !stdout.some(v => v > 100)) throw new Error('Missing transparent recap artwork');
  return duration;
}

export type WeeklyCut = {
  mp4: Buffer; seconds: number; assetIds: string[]; videoCount: number; photoCount: number;
};

export async function renderWeeklyReel(
  animation: Buffer, music: Buffer, videos: WeeklyVideo[], clips: WeeklyClip[],
  download: (video: WeeklyVideo) => Promise<Buffer>,
  remix = 0,
): Promise<WeeklyCut> {
  return withTempDir('fr94-weekly-', async dir => {
    const recap = join(dir, 'recap.webm');
    const master = join(dir, 'music.mp3');
    const cuts = join(dir, 'week.ffconcat');
    const output = join(dir, 'weekly.mp4');
    await writeFile(recap, animation);
    await writeFile(master, music);
    const plan = videoPlan(videos, clips, await recapLength(recap), remix);
    const seconds = plan.frames / 30;
    const start = plan.introFrames / 30;
    const paths = new Map<string,string>();
    const list: string[] = [];
    for (const [i, shot] of plan.shots.entries()) {
      const { video, offset, speed, frames } = shot;
      let path = paths.get(video.id);
      if (!path) {
        path = join(dir, 'source-' + i);
        await writeFile(path, await download(video));
        paths.set(video.id, path);
      }
      const filename = 'shot-' + i + '.mp4';
      await renderVideoShot({ path, outputPath: join(dir, filename), offset, speed, frames });
      list.push('file ' + filename);
    }
    await writeFile(cuts, list.join('\n') + '\n');

    // Keep the variable-time recap frames and final totals intact. The footage
    // stays at full brightness outside the small shadow around the lettering.
    const filter = [
      '[0:v]settb=AVTB,setpts=N/(30*TB)[base]',
      '[1:v]format=yuva420p,fps=30,setpts=PTS-STARTPTS+' + plan.introFrames + ',split[letters][mask]',
      "[mask]lutyuv=y=16:u=128:v=128,boxblur=lr=0:ar=8:ap=2,lut=a='min(val*2.7,255)'[shadow]",
      '[base][shadow]overlay=0:3:enable=gte(t\\,' + start + ')[shade]',
      '[shade][letters]overlay=0:0:enable=gte(t\\,' + start + ')[out]',
      '[2:a]atrim=start=' + plan.musicStart + ':duration=' + seconds + ',asetpts=PTS-STARTPTS,' +
        'volume=-1.5dB,afade=t=in:d=0.012,afade=t=out:st=' + (seconds - .38) + ':d=0.38[audio]',
    ].join(';');
    await run(bin, [
      ...flags, '-filter_complex_threads', '2', '-threads', '3', '-protocol_whitelist', 'file',
      '-f', 'concat', '-safe', '1', '-i', cuts, ...vp9, '-i', recap, '-protocol_whitelist', 'file', '-i', master,
      '-filter_complex', filter, '-map', '[out]', '-map', '[audio]',
      '-map_metadata', '-1', '-map_metadata:s', '-1', '-map_chapters', '-1',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-threads', '3', '-preset', 'veryfast',
      '-crf', '17', '-maxrate', Math.min(12000, Math.floor(360000 / seconds)) + 'k', '-bufsize', '12M',
      '-r', '30', '-g', '60', '-c:a', 'aac', '-b:a', '224k', '-ar', '48000', '-ac', '2',
      '-t', String(seconds), '-movflags', '+faststart', output,
    ], { timeout: 300_000 });
    const check = await probeVideo(output);
    const streams = check.raw.streams as Array<{ codec_type: string; duration: string; nb_frames?: string }>;
    const audio = streams.find(s => s.codec_type === 'audio');
    if (!audio || !(Math.abs(Number(audio.duration) - seconds) < .05) ||
        Number(streams.find(s => s.codec_type === 'video')?.nb_frames) !== plan.frames ||
        check.width !== 1080 || check.height !== 1920 || (await stat(output)).size > 50 * 1024 * 1024) {
      throw new Error('Incomplete weekly Reel');
    }
    return { mp4: await readFile(output), seconds, assetIds: [...paths.keys()], videoCount: paths.size, photoCount: 0 };
  });
}
