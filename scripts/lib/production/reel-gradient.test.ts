import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import sharp from 'sharp';
import { DEFAULT_GRADIENT, gradientStrip } from '../reel-gradient.js';
import type { TimelineClip } from '../reel-timeline.js';
import { resolveFfmpegBin } from './render-reel.js';
import { renderTimeline } from './render-timeline.js';

const common = { text: '', color: '#ffffff', size: 130, y: 1700 };
function still(assetId: string): TimelineClip {
  return { id: randomUUID(), kind: 'image', assetId, name: 'Shot', overlays: [],
    inFrame: 0, outFrame: 4, sourceFrames: 4, volume: 0 };
}

// Sample decoded pixels at 1/10 scale. The encoder uses limited-range BT.709.
function frames(mp4: Buffer) {
  const data = execFileSync(resolveFfmpegBin(false).bin, [
    '-v', 'error', '-i', 'pipe:0', '-an', '-vf', 'scale=108:192:in_color_matrix=bt709',
    '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1',
  ], { input: mp4 });
  return (n: number, x: number, y: number, count = 1) => {
    const start = ((n * 192 + y) * 108 + x) * 3;
    return data.subarray(start, start + count * 3);
  };
}

function near(value: number, expected: number) {
  assert.ok(Math.abs(value - expected) < 9, value + ' vs ' + expected);
}

test('gradient strip respects direction, fade length and premultiplied stop colours', () => {
  const { pixels, width, height } = gradientStrip();
  assert.deepEqual([width, height], [1, 1920]);
  assert.deepEqual([...pixels.slice(-4)], [0, 0, 0, 191]);
  assert.equal(pixels[760 * 4 + 3], 0);
  near(pixels[1344 * 4 + 3], 96);
  const g = { ...DEFAULT_GRADIENT, extent: 100, from: '#ff0000', fromOpacity: 1, to: '#0000ff' };
  const right = gradientStrip({ ...g, direction: 'right' });
  assert.deepEqual([right.width, right.height], [1080, 1]);
  assert.deepEqual([...right.pixels.slice(540 * 4, 541 * 4)], [255, 0, 0, 127]);
  const left = gradientStrip({ ...g, direction: 'left', toOpacity: 1 });
  assert.deepEqual([...left.pixels.slice(0, 4)], [0, 0, 255, 255]);
  assert.deepEqual([...left.pixels.slice(-4)], [255, 0, 0, 255]);
  const down = gradientStrip({ ...g, direction: 'down', toOpacity: 0.5 });
  assert.deepEqual([...down.pixels.slice(960 * 4, 961 * 4)], [170, 0, 85, 191]);
});

test('export matches preview strip across a cut and keeps the title above the gradient', async () => {
  const assetId = randomUUID();
  const gradient = { ...DEFAULT_GRADIENT, from: '#1f5fad', fromOpacity: 1 };
  const { mp4 } = await renderTimeline({
    timeline: { version: 1, clips: [still(assetId), still(assetId)], audio: [], layers: [
      { ...common, kind: 'text', id: 'title', text: 'FRANCE94', start: 3, end: 5 },
      { ...common, kind: 'gradient', id: 'fade', gradient, start: 2, end: 6 },
    ] },
    loadAsset: () => sharp({ create: {
      width: 54, height: 96, channels: 3, background: '#888888',
    } }).png().toBuffer(),
  });
  const sample = frames(mp4);
  const strip = gradientStrip(gradient).pixels;
  for (let frame = 0; frame < 8; frame++) {
    for (const y of [5, 120, 187]) {
      const offset = (y * 10 + 5) * 4;
      const alpha = frame >= 2 && frame < 6 ? strip[offset + 3] / 255 : 0;
      const rgb = sample(frame, 5, y);
      for (let i = 0; i < 3; i++) near(rgb[i], strip[offset + i] * alpha + 136 * (1 - alpha));
    }
    const brightest = Math.max(...sample(frame, 0, 155, 108 * 30));
    assert.equal(brightest > 210, frame === 3 || frame === 4);
  }
});

test('one image can be footage, a full-frame title and clipped transparent layers', async () => {
  // 3:1 source with translucent white edges and an opaque black centre.
  // Cover shows only black. Stretch and contain preserve both edges.
  const source = await sharp({ create: { width: 100, height: 100, channels: 4, background: '#000000' } })
    .extend({ left: 100, right: 100, background: '#ffffff99' }).png().toBuffer();
  const assetId = randomUUID();
  const requests: string[] = [];
  const graphic = { ...common, kind: 'graphic' as const, assetId };
  const { mp4 } = await renderTimeline({
    timeline: { version: 1, clips: [still(assetId)], audio: [], layers: [
      { ...graphic, id: 'legacy', start: 1, end: 2 },
      { ...graphic, id: 'logo', start: 2, end: 3, imageBox: { width: 300, x: 800, y: 1750, opacity: 0.5 } },
      { ...graphic, id: 'edge', start: 3, end: 4, imageBox: { width: 600, x: 0, y: 0, opacity: 1 } },
    ] },
    loadAsset: async id => { requests.push(id); return source; },
  });
  assert.deepEqual(requests, [assetId]);
  const sample = frames(mp4);
  near(sample(0, 5, 5)[0], 0);
  near(sample(1, 5, 5)[0], 153);
  near(sample(1, 54, 95)[0], 0);
  near(sample(2, 70, 174)[0], 77);
  near(sample(2, 80, 174)[0], 0);
  near(sample(2, 90, 174)[0], 77);
  near(sample(2, 90, 183)[0], 0);
  near(sample(3, 5, 5)[0], 0);
  near(sample(3, 20, 5)[0], 153);
  near(sample(3, 20, 15)[0], 0);
});
