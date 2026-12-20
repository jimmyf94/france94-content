import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import ffmpegStatic from 'ffmpeg-static';
import sharp from 'sharp';
import { probeVideo, withTempDir } from './video-preprocess.js';
import { videoPlan, type WeeklyVideo } from './weekly-reel-plan.js';
import { renderWeeklyReel } from './weekly-reel-render.js';

const bin = process.env.FFMPEG_PATH?.trim() || (typeof ffmpegStatic === 'string' ? ffmpegStatic : 'ffmpeg');
const ffmpeg = (...args: string[]) => promisify(execFile)(bin, ['-loglevel', 'error', ...args], { encoding: 'buffer' });

async function classicFixture(dir: string) {
  // Three frames, with uneven spacing like the production variable-rate Classic.
  for (const [i, width] of [180, 600, 600].entries()) {
    await sharp(Buffer.from(`<svg width="1080" height="1920" xmlns="http://www.w3.org/2000/svg">
      <rect width="${width}" height="160" fill="white"/></svg>`)).png().toFile(join(dir, i + '.png'));
  }
  const path = join(dir, 'classic.webm');
  await ffmpeg('-framerate', '20', '-i', join(dir, '%d.png'),
    '-vf', "setpts='if(eq(N,0),0,if(eq(N,1),20,271))'", '-vsync', 'vfr', '-c:v', 'libvpx-vp9',
    '-pix_fmt', 'yuva420p', '-auto-alt-ref', '0', '-deadline', 'realtime', '-cpu-used', '8', path);
  return readFile(path);
}

const video = (id: string, text = ''): WeeklyVideo => ({
  id, video_key: id, drive_file_id: id, checksum: null, media_type: 'video', activity: 'run',
  duration_seconds: 24, video_width: 1080, video_height: 1920, quality_score: 7,
  shot_day: '2026-12-09', visual_summary: text,
});

test('a manual recut changes footage or offsets while retaining the beat and deterministic retries', () => {
  for (const sources of [[video('a')], [video('a'), video('b'), video('c')]]) {
    const original = videoPlan(sources, [], 15);
    const next = videoPlan(sources, [], 15, 1);
    assert.deepEqual(next, videoPlan(sources, [], 15, 1));
    assert.notDeepEqual(next.shots, original.shots);
    assert.notDeepEqual(next.shots, videoPlan(sources, [], 15, 2).shots);
    assert.equal(next.musicStart, original.musicStart);
    assert.equal(next.frames, original.frames);
    assert.ok(next.shots.every(s => s.offset >= 0 && s.offset + s.frames / 30 * s.speed <= s.video.duration_seconds));
  }
});

test('beat cuts vary in speed and length without crossing scene boundaries or repeating frames', () => {
  const sources = [video('a','sprint'),video('b'),video('c'),video('d','Strava graphic'), video('a')];
  const clips = [
    { content_asset_id: 'b', start_sec: 0, end_sec: 9, visual_summary: 'road POV' },
    { content_asset_id: 'b', start_sec: 11, end_sec: 20, visual_summary: 'selfie' },
    { content_asset_id: 'c', start_sec: 1, end_sec: 12, visual_summary: 'rain' },
    { content_asset_id: 'c', start_sec: 13, end_sec: 24, visual_summary: 'GPS overlay' },
  ];
  const plan = videoPlan(sources, clips, 13.6);
  assert.equal(plan.frames, 466);
  assert.equal(plan.introFrames, 52);
  assert.ok(Math.abs(plan.musicStart + plan.introFrames / 30 - 55.3) < 1 / 30);
  assert.equal(plan.shots[0].video.id, 'a');
  assert.equal(plan.shots.at(-1)!.video.id, 'b');
  assert.ok(plan.shots.at(-1)!.frames >= 75);
  assert.equal(new Set(plan.shots.map(s => s.video.id)).size, 3);
  assert.ok(new Set(plan.shots.map(s => s.speed)).size >= 3);
  let frame = 0;
  for (const [i,s] of plan.shots.entries()) {
    const end = s.offset + s.frames * s.speed / 30;
    assert.ok(s.offset >= 0 && end <= 24);
    if (s.video.id === 'b') assert.ok(end <= 9 || (s.offset >= 11 && end <= 20));
    if (s.video.id === 'c') assert.ok(s.offset >= 1 && end <= 12);
    for (const other of plan.shots.slice(0,i).filter(o => o.video.id === s.video.id)) {
      assert.ok(s.offset >= other.offset + other.frames * other.speed / 30 || end <= other.offset);
    }
    frame += s.frames;
    const beat = frame * 139 / 1800;
    assert.ok(Math.abs(beat - Math.round(beat)) < .04);
  }
  assert.equal(frame, plan.frames);
  assert.throws(() => videoPlan([], [], 13), /No usable/);
  assert.throws(() => videoPlan([video('a','Strava stats')], [], 13), /No usable/);
  assert.throws(() => videoPlan([video('a')], [], 47), /Invalid/);
});

test('sparse weeks and long animations keep every slide on moving footage', () => {
  for (const duration of [3.65, 8.6, 13.6, 16, 24.7, 45]) {
    const p = videoPlan([{ ...video('a'), duration_seconds: 1 }], [], duration);
    assert.ok(p.frames >= 450 && (p.frames-p.introFrames)/30 >= duration-.02);
    assert.equal(p.shots.reduce((n,s) => n+s.frames, 0), p.frames);
    assert.ok(p.shots.every(s => s.offset + s.frames * s.speed / 30 <= 1));
  }
});

test('Classic plays over the cut until the last frame and only the music is audible', async () => {
  await withTempDir('reel-check-', async dir => {
    const master = join(dir,'master.mp3');
    const source = join(dir,'source.mp4');
    const output = join(dir,'reel.mp4');
    const classic = await classicFixture(dir);
    await ffmpeg('-f','lavfi','-i','color=c=red:s=360x640:r=30:d=24',
      '-f','lavfi','-i','sine=frequency=300:duration=24','-c:v','libx264','-preset','ultrafast','-c:a','aac',source);
    await ffmpeg('-f','lavfi','-i','sine=frequency=900:duration=75','-c:a','libmp3lame',master);
    const videoBytes = await readFile(source);
    let reads = 0;
    const cut = await renderWeeklyReel(classic, await readFile(master), [video('a')], [], async () => {
      reads++;
      return videoBytes;
    });
    assert.equal(reads, 1);
    assert.equal(cut.photoCount, 0);
    assert.equal(cut.videoCount, 1);
    await writeFile(output,cut.mp4);
    const probe = await probeVideo(output);
    assert.equal(probe.width,1080);
    assert.equal(probe.height,1920);
    assert.ok(probe.hasAudio);
    const { stdout } = await ffmpeg('-i',output,'-vf',
      "select='eq(n,36)+eq(n,60)+eq(n,465)',scale=108:192",'-vsync','0','-f','rawvideo','-pix_fmt','rgb24','-');
    const pixel = (frame: number, x: number) => {
      const i = ((frame * 192 + 7) * 108 + x) * 3;
      return [...stdout.subarray(i,i+3)];
    };
    assert.ok(pixel(0,8)[1]<20);
    assert.ok(pixel(1,8).every(v=>v>230) && pixel(1,45)[1]<20);
    assert.ok(pixel(2,45).every(v=>v>230) && pixel(2,95)[0]>230 && pixel(2,95)[1]<20);
    const { stdout: pcm } = await ffmpeg('-ss','8','-i',output,'-t','1','-ac','1','-ar','8000','-f','s16le','-');
    let cycles = 0;
    for (let i=2;i<pcm.length;i+=2) if (pcm.readInt16LE(i-2)<=0 && pcm.readInt16LE(i)>0) cycles++;
    assert.ok(Math.abs(cycles - 900) < 5);
  });
});
