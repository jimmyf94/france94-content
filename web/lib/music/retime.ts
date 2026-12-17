import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import ffmpegStatic from 'ffmpeg-static';

const run = promisify(execFile);
const limit = 50 * 1024 * 1024;
const fps = 30;

function validCuts(cuts: number[], frames: number) {
  let prev = 0;
  for (const cut of cuts) {
    if (!Number.isSafeInteger(cut) || cut <= prev || cut >= frames) return false;
    prev = cut;
  }
  return true;
}

// Map source frame numbers onto the new 30 fps clock in a single pass. Rounding
// down keeps each frame inside its own shot. The fps filter then drops repeats
// and fills gaps without blending footage across a cut. A balanced expression
// avoids ffmpeg's nesting limit without buffering one stream per shot.
function timeMap(from: number[], to: number[], lo = 0, hi = from.length - 1): string {
  if (hi === lo + 1) {
    return `${to[lo]}+floor((N-${from[lo]})*${to[hi] - to[lo]}/${from[hi] - from[lo]})`;
  }
  const mid = Math.floor((lo + hi) / 2);
  return `if(lt(N,${from[mid]}),${timeMap(from, to, lo, mid)},${timeMap(from, to, mid, hi)})`;
}

/** Recut the private weekly master. Its baked-in artwork moves with the footage. */
export async function retimeVideo(
  source: Buffer, originalCuts: number[], targetCuts: number[], totalFrames: number,
): Promise<Buffer> {
  if (!source.length || source.length > limit || !Number.isSafeInteger(totalFrames) ||
      totalFrames < 1 || totalFrames > 50 * fps || originalCuts.length > 120 ||
      originalCuts.length !== targetCuts.length || !validCuts(originalCuts, totalFrames) ||
      !validCuts(targetCuts, totalFrames)) {
    throw new Error('Invalid weekly edit');
  }
  const pts = timeMap([0, ...originalCuts, totalFrames], [0, ...targetCuts, totalFrames]);
  const maxKbps = Math.min(14000, Math.floor(360000 * fps / totalFrames));
  const dir = await mkdtemp(join(tmpdir(), 'f94-sync-'));
  try {
    const input = join(dir, 'source.mp4');
    const output = join(dir, 'synced.mp4');
    await writeFile(input, source);
    const { stdout } = await run(process.env.FFMPEG_PATH?.trim() || ffmpegStatic || 'ffmpeg', [
      '-nostdin', '-loglevel', 'error', '-xerror', '-abort_on', 'empty_output_stream',
      '-nostats', '-progress', 'pipe:1', '-filter_threads', '2', '-threads', '2',
      '-protocol_whitelist', 'file', '-f', 'mov', '-i', input,
      '-map', '0:V:0', '-an', '-sn', '-dn', '-map_metadata', '-1', '-map_metadata:s', '-1', '-map_chapters', '-1',
      '-vf', `settb=1/${fps},setpts='${pts}',fps=${fps},scale=1080:1920,setsar=1`,
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-threads', '3', '-preset', 'veryfast',
      '-crf', '17', '-maxrate', maxKbps + 'k', '-bufsize', '12M', '-g', '60',
      '-movflags', '+faststart', output,
    ], { timeout: 70_000, killSignal: 'SIGKILL', maxBuffer: 128 * 1024 });
    const encoded = Array.from(stdout.matchAll(/^frame=(\d+)/gm)).at(-1)?.[1];
    const { size } = await stat(output);
    if (Number(encoded) !== totalFrames || !size || size > limit) throw new Error('Incomplete weekly edit');
    return await readFile(output);
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
}
