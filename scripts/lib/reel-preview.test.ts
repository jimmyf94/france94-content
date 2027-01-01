import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import ffmpegStatic from 'ffmpeg-static';
import { PREVIEW_BUCKET, PREVIEW_PREFIX, basePreviewPath, previewObjectPath } from './reel-preview-path.js';
import { MAX_PER_RUN, MAX_SOURCE_BYTES, draftTimelines, encodeBasePreview, encodePoster, encodePreview, missingPreviews, type Source } from './reel-preview.js';
import { timelineAssetIds, type ReelTimeline } from './reel-timeline.js';
import { probeVideo, withTempDir } from './video-preprocess.js';

const source = (): Source => ({
  id: randomUUID(), drive_file_id: 'private-original', mime_type: 'video/quicktime',
  checksum: null, file_size: 100, duration_seconds: 1, thumbnail_path: null,
});
const ff = (...args: string[]) => execFileSync(process.env.FFMPEG_PATH || (typeof ffmpegStatic === 'string' ? ffmpegStatic : 'ffmpeg'),
  ['-v', 'error', '-nostdin', ...args], { timeout: 20_000 });

test('only supported sources get immutable preview keys, with no raw Drive IDs', () => {
  const asset = source();
  const path = previewObjectPath(asset)!;
  assert.equal(PREVIEW_BUCKET, 'asset-thumbnails');
  assert.ok(path.startsWith(PREVIEW_PREFIX + '/' + asset.id + '-'));
  assert.match(path, /-[a-f0-9]{16}\.mp4$/);
  assert.ok(!path.includes(asset.drive_file_id));
  assert.equal(path, previewObjectPath({ ...asset, mime_type: 'video/mp4' }));
  assert.notEqual(path, previewObjectPath({ ...asset, drive_file_id: 'new-id' }));
  const withHash = { ...asset, checksum: 'file-hash' };
  assert.equal(previewObjectPath(withHash), previewObjectPath({ ...withHash, drive_file_id: 'new-id' }));
  assert.notEqual(previewObjectPath(withHash), previewObjectPath({ ...withHash, checksum: 'replaced' }));
  assert.equal(previewObjectPath({ ...asset, id: '../invalid' }), null);
  assert.equal(previewObjectPath({ ...asset, mime_type: 'image/png' }), null);
  assert.match(previewObjectPath({ ...asset, mime_type: 'audio/x-wav' })!, /\.m4a$/);
  assert.match(previewObjectPath({ ...asset, mime_type: 'video/webm; codecs=vp9' })!, /\.webm$/);
});

test('draft order wins over database order, ignoring invalid timelines and repeated media', () => {
  const assets = [source(), source(), source()];
  const timeline = {
    version: 1,
    clips: [{ id: 'one', assetId: assets[0].id, kind: 'video', name: '', inFrame: 0, outFrame: 30,
      sourceFrames: 30, volume: 0, overlays: [] }],
    layers: [{ id: 'two', assetId: assets[1].id, kind: 'video', text: '', start: 0, end: 15,
      color: '#ffffff', size: 60, y: 0,
      video: { sourceFrames: 30, inFrame: 0, opacity: 1, volume: 0, x: 540, y: 960, scale: 1 } }],
    audio: [{ id: 'three', assetId: assets[2].id, name: '', start: 0, end: 30,
      inFrame: 0, sourceFrames: 30, volume: 1 }],
  };
  const draft = { reel_instructions: { timeline } };
  const ids = [...new Set(draftTimelines([{}, draft, { reel_instructions: { timeline: {} } }, draft]).flatMap(timelineAssetIds))];
  assert.deepEqual(ids, assets.map(a => a.id));
  const targets = missingPreviews(ids, [...assets].reverse(), new Set());
  assert.deepEqual(targets.map(t => t.source.id), ids);
});

test('only 40 new original files at most, skipping known previews and large inputs', () => {
  const assets = Array.from({ length: 60 }, source);
  const ids = assets.map(a => a.id);
  assets[1].file_size = MAX_SOURCE_BYTES + 1;
  assets[2].duration_seconds = 901;
  assets[3].mime_type = 'image/jpeg';
  const existing = new Set([basename(previewObjectPath(assets[0])!)]);
  const todo = missingPreviews([ids[3], ...ids, ...ids], assets, existing);
  assert.equal(todo.length, MAX_PER_RUN);
  assert.equal(MAX_PER_RUN, 40);
  assert.deepEqual(todo.map(t => t.source.id), ids.slice(4, 44));
});

test('only videos missing thumbnails need posters and previously encoded media can be reused', () => {
  const asset = source(), name = basename(previewObjectPath(asset)!);
  const plan = (names: string[]) => missingPreviews([asset.id], [asset], new Set(names));
  assert.equal(plan([])[0].poster, true);
  assert.equal(plan([name])[0].posterOnly, true);
  assert.deepEqual(plan([name, name + '.jpg']), []);
  asset.thumbnail_path = 'already-there.jpg';
  assert.equal(plan([])[0].poster, false);
  assert.deepEqual(plan([name]), []);
  asset.thumbnail_path = null;
  asset.mime_type = 'audio/wav';
  assert.equal(plan([])[0].poster, false);
});

async function fastStart(path: string) {
  const bytes = await readFile(path);
  assert.ok(bytes.indexOf('moov') > 0 && bytes.indexOf('moov') < bytes.indexOf('mdat'));
}

const rapidCut = (assetId: string): ReelTimeline => ({
  version: 1, audio: [], clips: [[14, 17], [0, 1], [20, 25]].map(([inFrame, outFrame], i) => ({
    id: 'shot-' + i, assetId, name: '', kind: 'video', volume: 0,
    sourceFrames: 30, inFrame, outFrame, overlays: [],
  })),
});

test('continuous preview key includes cut timing and proxies, excludes live transforms', () => {
  const asset = source(), t = rapidCut(asset.id), paths = { [asset.id]: previewObjectPath(asset)! };
  const key = basePreviewPath(t, paths);
  assert.match(key!, /^reel-base\/v1\/[a-f0-9]{64}\.mp4$/);
  assert.equal(basePreviewPath(t, {}), null);
  assert.equal(basePreviewPath(t, { [asset.id]: PREVIEW_PREFIX + '/layer.webm' }), null);
  t.clips[0].transform = { x: 32, y: 120, scale: 2, opacity: 0.4 };
  t.clips[0].id = 'replaced';
  assert.equal(basePreviewPath(t, paths), key);
  t.clips[0].inFrame++;
  assert.notEqual(basePreviewPath(t, paths), key);
  t.clips[0].transform.fit = 'contain';
  assert.equal(basePreviewPath(t, paths), null);
  t.clips[0].transform.fit = 'cover';
  t.clips[0].volume = 1;
  assert.equal(basePreviewPath(t, paths), null);
});

test('continuous preview preserves exact frame windows and order on repeated sources without audio', () =>
  withTempDir('reel-base-', async dir => {
    const asset = source(), input = join(dir, 'input.mp4');
    ff('-f', 'lavfi', '-i', "color=black:s=320x180:r=30:d=1,geq=lum='if(lt(N,15),20,220)':cb=128:cr=128",
      '-f', 'lavfi', '-i', 'sine=d=1', '-c:v', 'libx264', '-c:a', 'aac', input);
    const output = await encodeBasePreview(rapidCut(asset.id), new Map([[asset.id, input]]), dir);
    const probe = await probeVideo(output);
    assert.deepEqual([probe.width, probe.height, probe.hasAudio], [540, 960, false]);
    const frames = ff('-i', output, '-vf', 'scale=1:1', '-pix_fmt', 'gray', '-f', 'rawvideo', 'pipe:1');
    assert.deepEqual(Array.from(frames, x => Number(x > 128)), [0, 1, 1, 0, 1, 1, 1, 1, 1]);
    await fastStart(output);
  }));

test('portrait MOV becomes 540x960 AVC + AAC with front-loaded index and 0.5s seek points', () =>
  withTempDir('reel-preview-', async dir => {
    const input = join(dir, 'source.mov');
    ff('-f', 'lavfi', '-i', 'testsrc2=s=720x1280:r=30:d=1',
      '-f', 'lavfi', '-i', 'sine=d=1', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', input);
    const output = await encodePreview(input, dir, 'video/mp4');
    assert.ok(output);
    const result = await probeVideo(output);
    assert.equal(result.width, 540);
    assert.equal(result.height, 960);
    assert.equal(result.durationSeconds, 1);
    assert.deepEqual((result.raw.streams as { codec_name: string }[]).map(s => s.codec_name), ['h264', 'aac']);
    const frames = ff('-skip_frame', 'nokey', '-i', output, '-vf', 'scale=2:2',
      '-fps_mode', 'passthrough', '-pix_fmt', 'gray', '-f', 'rawvideo', 'pipe:1');
    assert.equal(frames.length, 2 * 4);
    const poster = await encodePoster(output);
    assert.equal(poster.readUInt16BE(0), 0xffd8);
    assert.ok(poster.length < 50_000);
    await fastStart(output);
  }));

test('WAV becomes an audio-only, fast-start M4A', () => withTempDir('reel-preview-', async dir => {
  const input = join(dir, 'source.wav');
  ff('-f', 'lavfi', '-i', 'sine=d=1', input);
  const output = await encodePreview(input, dir, 'audio/mp4');
  assert.ok(output);
  const result = await probeVideo(output);
  assert.equal(result.width, null);
  assert.equal(result.hasAudio, true);
  assert.ok(Math.abs(result.durationSeconds! - 1) < 0.05);
  await fastStart(output);
}));

test('silent landscape HLG is tone mapped to SDR with the original framing', () =>
  withTempDir('reel-preview-', async dir => {
    const input = join(dir, 'source.mp4');
    ff('-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=60:d=0.4', '-c:v', 'libx264', '-preset', 'ultrafast',
      '-x264-params', 'colorprim=bt2020:transfer=arib-std-b67:colormatrix=bt2020nc', input);
    const original = await probeVideo(input);
    assert.equal((original.raw.streams as { color_transfer: string }[])[0].color_transfer, 'arib-std-b67');
    const output = await encodePreview(input, dir, 'video/mp4');
    assert.ok(output);
    const result = await probeVideo(output);
    assert.equal(result.width, 540);
    assert.equal(result.height, 304);
    assert.equal(result.hasAudio, false);
    assert.equal((result.raw.streams as { color_transfer: string }[])[0].color_transfer, 'bt709');
  }));

test('normal WebM footage and larger camera originals qualify without a draft', async () => {
  const camera = {...source(),file_size:315*1024*1024,duration_seconds:246};
  assert.equal(missingPreviews([camera.id],[camera],new Set()).length,1);
  await withTempDir('reel-preview-',async dir=>{
    const input=join(dir,'opaque.webm');
    ff('-f','lavfi','-i','testsrc2=s=240x320:r=30:d=0.4','-c:v','libvpx-vp9','-deadline','realtime',input);
    const output=await encodePreview(input,dir,'video/webm');
    assert.ok(output);
    const result=await probeVideo(output);
    assert.equal(result.width,240);
    assert.ok(Math.abs(result.durationSeconds!-0.4)<0.05);
  });
});

test('VP9 preview keeps both transparent and opaque pixels, without flattening', () =>
  withTempDir('reel-preview-', async dir => {
    const input = join(dir, 'source.webm');
    ff('-f', 'lavfi', '-i', 'color=white:s=120x120:r=30:d=0.3,format=yuva420p,' +
      "geq=lum=235:cb=128:cr=128:a='if(lt(X,60),255,0)'", '-c:v', 'libvpx-vp9',
      '-auto-alt-ref', '0', '-pix_fmt', 'yuva420p', '-deadline', 'realtime', '-cpu-used', '8', input);
    const output = await encodePreview(input, dir, 'video/webm');
    assert.ok(output);
    const alpha = ff('-c:v', 'libvpx-vp9', '-i', output, '-vf', 'alphaextract,scale=16:16',
      '-frames:v', '1', '-pix_fmt', 'gray', '-f', 'rawvideo', 'pipe:1');
    assert.ok(alpha[0] > 245 && alpha[15] < 10);
  }));
