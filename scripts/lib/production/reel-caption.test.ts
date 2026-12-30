import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';
import sharp from 'sharp';
import { renderCaption } from '../reel-caption.js';
import { FONT_CATALOG, fontUrl, parseFont, validateFontBytes } from '../reel-fonts.js';
import { parseTimeline, splitSelection, type TimelineOverlay } from '../reel-timeline.js';
import { resolveFfmpegBin } from './render-reel.js';
import { renderTimeline } from './render-timeline.js';

const wasm = () => readFile(createRequire(import.meta.url).resolve('@resvg/resvg-wasm/index_bg.wasm'));
const face = (id: string, weight: number, italic = false) =>
  readFile(new URL('../../../web/public' + fontUrl(id, weight, italic), import.meta.url));
const width = 1080;
const frameSize = width * 1920;
const title: TimelineOverlay = {
  id: 'title', kind: 'text', text: 'DÉNIA\nJ-94', color: '#ffffff', size: 96, y: 863,
  start: 1, end: 7, font: 'poppins', weight: 400, lineHeight: 1, letterSpacing: 0,
};

// Place the preview PNG at its actual Reel coordinates, without resizing or
// rounding. A monochrome shot lets us compare luma after H.264 compression.
async function preview(cue: TimelineOverlay, bytes: Uint8Array) {
  const { png, top, height } = await renderCaption(cue, bytes, wasm);
  const { data, info } = await sharp(png).flatten({ background: '#000000' })
    .greyscale().raw().toBuffer({ resolveWithObject: true });
  assert.equal(info.width, width);
  assert.equal(info.height, height);
  assert.ok(Number.isInteger(top) && top >= 0 && top + height <= 1920);
  const output = Buffer.alloc(frameSize);
  data.copy(output, top * width);
  return output;
}

function ink(pixels: Buffer) {
  let left = width, right = 0, top = 1920, bottom = 0, area = 0;
  for (let i = 0; i < pixels.length; ++i) {
    if (pixels[i] < 180) continue;
    const x = i % width, y = Math.floor(i / width);
    left = Math.min(left, x);
    right = Math.max(right, x);
    top = Math.min(top, y);
    bottom = Math.max(bottom, y);
    ++area;
  }
  assert.ok(area > 1000, 'missing caption ink');
  return { width: right - left, height: bottom - top, area };
}

test('every bundled face is addressable, readable and covers French accents', async () => {
  const folder = new URL('../../../web/public/reel-fonts/', import.meta.url);
  const paths = new Set<string>();
  const ids = new Set(FONT_CATALOG.map(f => f.id));
  assert.equal(ids.size, FONT_CATALOG.length);
  assert.ok(ids.size >= 25);
  for (const { id, weights, defaultWeight } of FONT_CATALOG) {
    assert.ok(weights.some(w => w === defaultWeight), id + ' is missing its default weight');
    for (const weight of weights) {
      for (const italic of [false, true]) {
        const url = fontUrl(id, weight, italic);
        assert.match(url, /^\/reel-fonts\//);
        if (paths.has(url)) continue;
        paths.add(url);
        const bytes = await face(id, weight, italic);
        assert.doesNotThrow(() => validateFontBytes(bytes), url);
        const font = parseFont(bytes);
        for (const c of 'éèàÊçîÀÔœÉïù€’…') assert.ok(font.charToGlyphIndex(c) > 0, url + ' lacks ' + c);
      }
    }
  }
  for (const file of await readdir(folder, { recursive: true })) {
    if (/\.(woff|ttf|otf)$/i.test(file)) {
      assert.ok(paths.has('/reel-fonts/' + file.replaceAll('\\', '/')), 'unreachable font ' + file);
    }
  }
});

test('France94 fonts, weight, italic, tracking and leading change the actual preview pixels', async () => {
  const regular = await face('poppins', 400);
  const base = await preview(title, regular);
  const bounds = ink(base);
  const bold = await preview({ ...title, weight: 700 }, await face('poppins', 700));
  assert.ok(ink(bold).area > bounds.area);
  const italic = await preview({ ...title, italic: true }, await face('poppins', 400, true));
  assert.ok(!base.equals(italic));
  const outfit = await preview({ ...title, font: 'outfit' }, await face('outfit', 400));
  assert.ok(!base.equals(outfit));
  const uploaded = { ...title, font: 'custom-' + randomUUID() };
  const plain = await preview(uploaded, Uint8Array.from(regular));
  assert.ok(base.equals(plain), 'same font bytes produced different results after upload');
  const emphasis = await preview({ ...uploaded, weight: 700 }, regular);
  assert.ok(ink(emphasis).area > bounds.area);
  const slanted = await preview({ ...uploaded, italic: true }, regular);
  assert.ok(!plain.equals(slanted));
  const tracked = ink(await preview({ ...title, letterSpacing: 8 }, regular));
  const spaced = ink(await preview({ ...title, lineHeight: 1.5 }, regular));
  assert.ok(tracked.width >= bounds.width + 28);
  assert.ok(Math.abs(spaced.height - bounds.height - 48) <= 1);
  await assert.rejects(preview({ ...uploaded, text: '🚲' }, regular), /character|glyph/i);
});

test('decoded frames match preview across a shot cut and a split switching to a private font', async () => {
  const assetId = randomUUID();
  const shot = { assetId, name: 'Black', kind: 'image' as const, sourceFrames: 4, inFrame: 0,
    outFrame: 4, volume: 0, overlays: [] };
  const cue = { ...title, weight: 700, italic: true, letterSpacing: 3.5, lineHeight: 1.28,
    outline: '#888888', outlineWidth: 5, background: '#444444', backgroundOpacity: 0.7 };
  const split = splitSelection({
    version: 1, audio: [], clips: [{ ...shot, id: 'a' }, { ...shot, id: 'b' }], layers: [cue],
  }, cue.id, 5);
  const custom = 'custom-' + randomUUID();
  const edits = split.timeline.layers!.map(o => o.id === split.selected
    ? { ...o, font: custom, weight: 400, y: 1267 } : o);
  const timeline = parseTimeline(JSON.parse(JSON.stringify({ ...split.timeline, layers: edits })));
  const [left, right] = timeline.layers!;
  assert.deepEqual(left, { ...cue, end: 5 });
  assert.deepEqual(right, { ...cue, id: split.selected, start: 5, font: custom, weight: 400, y: 1267 });
  // Simulate a user uploading a different face. The renderer must use those
  // private bytes, not an installed font or the previous half's glyphs.
  const upload = await face('anton', 400);
  const first = await preview(left, await face('poppins', 700, true));
  const second = await preview(right, upload);
  const requested: string[] = [];
  const { mp4 } = await renderTimeline({
    timeline,
    loadAsset: () => sharp({ create: { width: 54, height: 96, channels: 3, background: '#000000' } }).png().toBuffer(),
    loadFont: async id => { requested.push(id); return upload; },
  });
  assert.deepEqual(requested, [custom]);
  const frames = execFileSync(resolveFfmpegBin(false).bin,
    ['-v', 'error', '-i', 'pipe:0', '-an', '-pix_fmt', 'gray', '-f', 'rawvideo', 'pipe:1'],
    { input: mp4, maxBuffer: 9 * frameSize });
  assert.equal(frames.length, 8 * frameSize);
  for (let n = 0; n < 8; ++n) {
    const frame = frames.subarray(n * frameSize, (n + 1) * frameSize);
    if (n === 0 || n === 7) {
      assert.equal(frame.findIndex(v => v > 32), -1, 'caption leaked into frame ' + n);
      continue;
    }
    const expected = n < 5 ? first : second;
    let union = 0, intersection = 0, difference = 0, signal = 0;
    for (let i = 0; i < frameSize; ++i) {
      if (frame[i] > 180 || expected[i] > 180) ++union;
      if (frame[i] > 180 && expected[i] > 180) ++intersection;
      difference += Math.abs(frame[i] - expected[i]);
      signal += expected[i];
    }
    // Keep an explicit shape check so an off-by-one offset cannot disappear
    // into the average error across a mostly black 1080 × 1920 frame.
    assert.ok(intersection / union > 0.975, 'ink overlap on frame ' + n + ' = ' + intersection / union);
    assert.ok(difference / signal < 0.08, 'relative luma error on frame ' + n + ' = ' + difference / signal);
  }
});
