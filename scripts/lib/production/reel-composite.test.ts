import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import type { TimelineClip, TimelineOverlay } from '../reel-timeline.js';
import { withTempDir } from '../video-preprocess.js';
import { resolveFfmpegBin } from './render-reel.js';
import { renderTimeline } from './render-timeline.js';

const bin = resolveFfmpegBin(false).bin;
function ff(args: string[], input?: Buffer) {
  return execFileSync(bin, ['-loglevel', 'error', '-nostdin', ...args], { input, maxBuffer: 8 * 1024 * 1024 });
}
function readFrames(mp4: Buffer) {
  const data = ff(['-i', 'pipe:0', '-an', '-vf', 'scale=108:192:in_color_matrix=bt709',
    '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], mp4);
  return (n: number, x: number, y: number) => {
    const i = ((n * 192 + y) * 108 + x) * 3;
    return [...data.subarray(i, i + 3)];
  };
}
function near(rgb: number[], expected: number[]) {
  assert.ok(expected.every((c, i) => Math.abs(rgb[i] - c) < 14), rgb + ' vs ' + expected);
}
function shot(assetId: string, frames: number, transform?: TimelineClip['transform']): TimelineClip {
  return { id: randomUUID(), assetId, transform, name: 'Camera', kind: 'image', sourceFrames: 60,
    inFrame: 0, outFrame: frames, volume: 0, overlays: [] };
}
function film(assetId: string, start: number, end: number, patch: Partial<NonNullable<TimelineOverlay['video']>> = {}): TimelineOverlay {
  return { id: randomUUID(), assetId, kind: 'video', text: 'Overlay', color: '#ffffff', y: 960, size: 60, start, end,
    video: { scale: 1, x: 540, y: 960, sourceFrames: 60, inFrame: 0, opacity: 1, volume: 0, ...patch } };
}
const still = (background: string) => sharp({ create: { width: 240, height: 120, channels: 3, background } }).png().toBuffer();

// The first 43 frames have a white left half, then a white right half.
// The opposite half is fully transparent. WebM stores whole millisecond timestamps.
function animation(codec: string, output: string, sparse = false) {
  return ff(['-f', 'lavfi', '-i', "color=white:s=120x120:r=30:d=2,format=yuva420p," +
    "geq=lum=235:cb=128:cr=128:a='if(eq(lt(X,60),lt(N,43)),255,0)'" +
    (sparse ? ",select='eq(n,0)+eq(n,43)+eq(n,59)'" : ''),
    '-fps_mode', 'vfr',
    '-c:v', codec, '-auto-alt-ref', '0', '-pix_fmt', 'yuva420p', '-deadline', 'realtime', '-cpu-used', '8', '-f', 'webm', output]);
}

test('VP9 alpha holds across a cut while a resized VP8 overlay composites above it', async () => {
  await withTempDir('reel-alpha-', async dir => {
    const file = join(dir, 'animated.webm');
    animation('libvpx-vp9', file);
    const streamed = animation('libvpx', 'pipe:1'); // no duration or seek index
    const base = randomUUID(), vp9 = randomUUID(), vp8 = randomUUID();
    const sources = new Map<string, Buffer>([[base, await still('#222222')], [vp9, await readFile(file)], [vp8, streamed]]);
    const { mp4, log } = await renderTimeline({
      timeline: { version: 1, clips: [shot(base, 8), shot(base, 11)], audio: [], layers: [
        film(vp9, 2, 16, { inFrame: 36 }),
        film(vp8, 7, 12, { scale: 0.5, x: 800, y: 960, opacity: 0.5 }),
      ] },
      loadAsset: async id => sources.get(id)!,
    });
    const rgb = readFrames(mp4);
    assert.equal(log.frames, 19);
    for (let n = 0; n < log.frames; n++) {
      const left = n >= 2 && n < 9;
      const right = n >= 9 && n < 16;
      near(rgb(n, 30, 96), Array(3).fill(left ? 255 : 34));
      near(rgb(n, 90, 96), Array(3).fill(right ? 255 : 34));
      near(rgb(n, 68, 96), Array(3).fill(right ? 255 : n >= 7 && n < 12 ? 145 : 34));
      near(rgb(n, 68, 60), Array(3).fill(right ? 255 : 34));
      near(rgb(n, 60, 10), [34, 34, 34]);
    }
  });
});

test('Four concurrent video layers and a sparse WebM main track hold the correct frame after trimming', async () => {
  await withTempDir('reel-sparse-', async dir => {
    const file = join(dir, 'sparse.webm');
    animation('libvpx-vp9', file, true);
    const source = randomUUID();
    const positions = [150, 400, 650, 900];
    const { mp4 } = await renderTimeline({
      timeline: { version: 1, audio: [], clips: [
        { ...shot(source, 48, { x: 540, y: 960, scale: 1, fit: 'contain' }), kind: 'video', inFrame: 40 },
      ], layers: positions.map((x, i) => film(source, i, 8 - i, { inFrame: 41, scale: 0.15, x, y: 200 })) },
      loadAsset: () => readFile(file),
    });
    const rgb = readFrames(mp4);
    const white = [255, 255, 255], black = [0, 0, 0];
    for (let n = 0; n < 8; n++) {
      near(rgb(n, 30, 96), n < 3 ? white : black);
      near(rgb(n, 80, 96), n < 3 ? black : white);
      for (const [i, x] of positions.entries()) {
        const active = n >= i && n < 8 - i;
        near(rgb(n, x / 10 - 4, 20), active && n < i + 2 ? white : black);
        near(rgb(n, x / 10 + 4, 20), active && n >= i + 2 ? white : black);
      }
    }
  });
});

test('Fit and Fill transform both the primary photo and footage, with independent timed overlay audio', async () => {
  await withTempDir('reel-pip-', async dir => {
    const file = join(dir, 'camera.mp4');
    ff(['-f', 'lavfi', '-i', 'color=white:s=240x120:r=30:d=2',
      '-f', 'lavfi', '-i', 'anoisesrc=c=white:r=48000:d=2:a=0.25:seed=94',
      '-af', "volume=0:enable='lt(t,1)'", '-c:v', 'libx264', '-c:a', 'aac', file]);
    const src = randomUUID(), photo = randomUUID();
    const bytes = await readFile(file);
    const images = await still('#ffffff');
    let reads = 0;
    const { mp4 } = await renderTimeline({
      timeline: { version: 1, audio: [], clips: [
        shot(photo, 8, { scale: 0.5, x: 270, y: 700 }),
        { ...shot(src, 8, { scale: 0.5, x: 810, y: 700, fit: 'contain' }), kind: 'video' },
        shot(photo, 8, { scale: 2, x: 540, y: 240, fit: 'contain', opacity:0.5 }),
      ], layers: [
        film(src, 2, 14, { inFrame: 27, volume: 0.8, x: 540, y: 1750, scale: 0.4 }),
        film(src, 15, 23, { inFrame: 30, volume: 0, x: 540, y: 1750, scale: 0.4 }),
      ] },
      loadAsset: async id => { reads++; return id === src ? bytes : images; },
    });
    assert.equal(reads, 2);
    const rgb = readFrames(mp4);
    const white = [255, 255, 255], black = [0, 0, 0];
    near(rgb(2, 27, 105), white);
    near(rgb(2, 27, 130), black);
    near(rgb(2, 75, 70), black);
    near(rgb(9, 27, 70), black);
    near(rgb(9, 75, 70), white);
    near(rgb(9, 75, 95), black);
    near(rgb(17, 8, 70), [127,127,127]);
    near(rgb(17, 54, 175), white); // the upper video remains fully bright
    near(rgb(17, 8, 90), black);
    near(rgb(9, 54, 175), white);
    near(rgb(14, 54, 175), black);
    const pcm = ff(['-i', 'pipe:0', '-vn', '-ac', '1', '-ar', '48000', '-f', 's16le', 'pipe:1'], mp4);
    const energy = (frame: number) => {
      let total = 0;
      for (let i = frame * 1600; i < (frame + 1) * 1600; i++) total += Math.abs(pcm.readInt16LE(i * 2));
      return total / 1600;
    };
    assert.ok(energy(3) < 5 && energy(7) > 250 && energy(8) > 250 && energy(11) > 250 && energy(20) < 5);
  });
});
