import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import { probeVideo, withTempDir } from '../video-preprocess.js';
import type { ReelTimeline, TimelineClip } from '../reel-timeline.js';
import { resolveFfmpegBin } from './render-reel.js';
import { renderTimeline } from './render-timeline.js';

const bin = resolveFfmpegBin(false).bin;
function ffmpeg(...args: string[]) {
  return execFileSync(bin, ['-nostdin', '-loglevel', 'error', ...args], { maxBuffer: 8 * 1024 * 1024 });
}
function clip(assetId: string, from: number, to: number): TimelineClip {
  return {
    id: randomUUID(), name: 'Shot', kind: 'video', assetId, inFrame: from, outFrame: to,
    sourceFrames: 30, volume: 1, overlays: [],
  };
}

test('timeline preserves cut frames, offset audio, text and graphic windows across repeated media', async () => {
  await withTempDir('reel-edit-test-', async dir => {
    const mp4 = path.join(dir, 'source.mp4');
    const wav = path.join(dir, 'sound.wav');
    ffmpeg('-f', 'lavfi', '-i', 'color=red:s=320x240:r=30:d=0.5',
      '-f', 'lavfi', '-i', 'color=blue:s=320x240:r=30:d=0.5',
      '-f', 'lavfi', '-i', 'anoisesrc=d=1:c=pink:a=0.5',
      '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0[out]', '-map', '[out]', '-map', '2:a',
      '-c:v', 'libx264', '-c:a', 'aac', mp4);
    ffmpeg('-f', 'lavfi', '-i', 'anoisesrc=d=1:c=white:a=0.2', wav);
    const png = (color: string) => sharp({ create: {
      width: 120, height: 240, channels: 4, background: color,
    } }).png().toBuffer();
    const sources = new Map<string, Buffer>();
    function add(buffer: Buffer) {
      const id = randomUUID();
      sources.set(id, buffer);
      return id;
    }
    const video = add(await readFile(mp4));
    const graphics = add(await png('#ff00ff'));
    const photo = add(await png('#001000'));
    const sound = add(await readFile(wav));
    const timeline: ReelTimeline = {
      version: 1,
      clips: [
        { ...clip(video, 16, 25), volume: 0 },
        { ...clip(photo, 0, 15), kind: 'image', overlays: [
          { id: 'graphic', kind: 'graphic', assetId: graphics, text: '', start: 2, end: 4, color: '#ffffff', size: 60, y: 200 },
          { id: 'headline', kind: 'text', text: 'Dénia & 94 %\n<test>', start: 5, end: 13, color: '#ffffff', size: 120, y: 960 },
        ] },
        clip(video, 0, 6),
        { ...clip(video, 22, 23), volume: 0 },
      ],
      audio: [{ id: 'mix', name: 'Sound', assetId: sound, start: 10, end: 16, inFrame: 3, sourceFrames: 30, volume: 0.6 }],
    };
    const requested: string[] = [];
    const result = await renderTimeline({
      timeline, loadAsset: async id => { requested.push(id); return sources.get(id)!; },
    });
    assert.equal(requested.length, sources.size);
    assert.ok(result.thumbnailJpeg.length);
    const dest = path.join(dir, 'final.mp4');
    await writeFile(dest, result.mp4);
    const probe = await probeVideo(dest);
    assert.equal(probe.width, 1080);
    assert.equal(probe.height, 1920);
    assert.ok(probe.hasAudio);
    assert.ok(Math.abs(probe.durationSeconds! - 31 / 30) < 0.002);
    const frames = ffmpeg('-i', dest, '-an', '-vf', 'scale=108:192', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-');
    const len = 108 * 192 * 3;
    const first = (n: number) => frames.subarray(n * len, n * len + 3);
    const max = (n: number) => Math.max(...frames.subarray(n * len, (n + 1) * len));
    assert.equal(frames.length, len * 31);
    assert.ok(first(0)[2] > 210 && first(8)[2] > 210);
    assert.ok(max(9) < 50 && max(10) < 50);
    assert.ok(first(11)[0] > 210 && first(12)[2] > 210 && max(13) < 50);
    assert.ok(max(14) > 180 && max(21) > 180 && max(22) < 50);
    assert.ok(first(24)[0] > 210 && first(29)[0] > 210 && first(30)[2] > 210);
    const audio = ffmpeg('-i', dest, '-vn', '-ac', '1', '-ar', '48000', '-f', 's16le', '-');
    const loudness = (n: number) => {
      let total = 0;
      for (let i = n * 1600; i < (n + 1) * 1600; i++) total += Math.abs(audio.readInt16LE(2 * i));
      return total / 1600;
    };
    assert.ok(loudness(3) < 5 && loudness(12) > 100 && loudness(21) < 5 && loudness(27) > 100);
  });
});

test('graphic entrance uses shot-local, inclusive start and exclusive end frames', async () => {
  await withTempDir('reel-entrance-test-', async dir => {
    const baseId = randomUUID();
    const graphicId = randomUUID();
    const shot = { ...clip(baseId, 0, 9), kind: 'image' as const };
    const result = await renderTimeline({
      timeline: { version: 1, audio: [], clips: [
        { ...shot, id: randomUUID(), outFrame: 3 },
        { ...shot, overlays: [{ id: 'moving', kind: 'graphic', assetId: graphicId,
          text: '', start: 2, end: 8, enterFrames: 4, color: '#ffffff', size: 60, y: 200 }] },
      ] },
      loadAsset: id => sharp({ create: { width: 54, height: 96, channels: 4,
        background: id === graphicId ? '#ffffff' : '#000000' } }).png().toBuffer(),
    });
    const dest = path.join(dir,'entrance.mp4');
    await writeFile(dest,result.mp4);
    const pixels = ffmpeg('-i',dest,'-an','-vf','crop=2:32:0:0','-f','rawvideo','-pix_fmt','gray','-');
    const rows = Array.from({length: 12}, (_,n) => {
      const start = pixels.subarray(n*64,(n+1)*64).findIndex(p=>p>128);
      return start < 0 ? null : start/2;
    });
    assert.deepEqual(rows,[null,null,null,null,null,18,14,10,4,0,0,null]);
  });
});

test('a free title spans the cut with its face, translucent background and outline intact', async () => {
  await withTempDir('reel-styled-title-', async dir => {
    const id = randomUUID();
    const shot = { ...clip(id, 0, 4), kind: 'image' as const };
    const title = { kind: 'text' as const, text: 'III Dénia', start: 2, end: 6,
      size: 128, color: '#ffffff', background: '#ff0000', outline: '#00ff00' };
    const result = await renderTimeline({
      timeline: { version: 1, audio: [], clips: [
        { ...shot, id: randomUUID() }, shot,
      ], layers: [
        { ...title, id: 'contrast', y: 240, text: 'Été & <test>', backgroundOpacity: 0.5, outlineWidth: 12 },
        ...(['sans', 'condensed', 'serif', 'mono'] as const).map((font, i) => ({
          ...title, id: font, font, y: 540 + i * 360, backgroundOpacity: 0, outlineWidth: 0,
        })),
      ] },
      loadAsset: () => sharp({ create: { width: 54, height: 96, channels: 4, background: '#000000' } }).png().toBuffer(),
    });
    const dest = path.join(dir, 'styled.mp4');
    await writeFile(dest, result.mp4);
    const pixels = ffmpeg('-i', dest, '-an', '-vf', 'scale=360:640', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-');
    const line = 360 * 3, frame = line * 640;
    assert.equal(pixels.length, 8 * frame);
    for (let n = 0; n < 8; n++) {
      const start = n * frame;
      let box = 0, border = 0, ink = 0;
      for (let i = start; i < start + 140 * line; i += 3) {
        const [r, g, b] = [pixels[i], pixels[i + 1], pixels[i + 2]];
        if (r > 85 && r < 175 && g < 30 && b < 30) box++;
        if (g > 160 && r < 75 && b < 75) border++;
        if (Math.min(r, g, b) > 200) ink++;
      }
      if (n < 2 || n >= 6) assert.equal(box + border + ink, 0);
      else assert.ok(box > 1000 && border > 300 && ink > 300, 'missing style on frame ' + n);
    }
    // Compare the same glyphs in four fonts on the same frame. Width zero
    // and opacity zero must not paint an outline or background.
    const faces = [180, 300, 420, 540].map(y => {
      let left = 360, right = 0, area = 0;
      for (let j = y - 40; j < y + 40; j++) {
        for (let x = 0; x < 360; x++) {
          const i = 3 * frame + j * line + x * 3;
          assert.ok(Math.abs(pixels[i] - pixels[i + 1]) < 45);
          if (pixels[i] > 170) {
            left = Math.min(left, x);
            right = Math.max(right, x);
            area++;
          }
        }
      }
      assert.ok(area > 300);
      return { area, width: right - left + 1 };
    });
    assert.ok(Math.abs(faces[1].width / faces[0].width - 0.75) < 0.04);
    assert.equal(new Set(faces.map(f => f.width + '-' + Math.round(f.area / 100))).size, 4);
  });
});

test('a 30 fps trim keeps the last visible frame of a 24 fps camera source without audio', async () => {
  await withTempDir('reel-24fps-test-', async dir => {
    const mp4 = path.join(dir, 'silent.mp4');
    ffmpeg('-f', 'lavfi', '-i', 'testsrc2=s=320x240:r=24:d=1', '-c:v', 'libx264', mp4);
    const result = await renderTimeline({
      timeline: { version: 1, clips: [clip(randomUUID(), 29, 30)], audio: [] },
      loadAsset: () => readFile(mp4),
    });
    assert.equal(result.log.frames, 1);
    assert.ok(result.thumbnailJpeg.length);
  });
});

test('invalid shot lengths stop before any media is requested', async () => {
  await assert.rejects(renderTimeline({
    timeline: { version: 1, clips: [clip(randomUUID(), 1, 31)], audio: [] },
    loadAsset: async () => { throw new Error('Should never download'); },
  }), /Invalid shot duration/);
});
