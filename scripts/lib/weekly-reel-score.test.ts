import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import { withTempDir } from './video-preprocess.js';
import { writeWeeklyScore } from './weekly-reel-score.js';

test('weekly score is a stereo 48 kHz WAV with headroom, an aligned downbeat and a clean tail', async () => {
  await withTempDir('reel-score-', async dir => {
    const path = join(dir, 'score.wav');
    const seconds = 4.5;
    const stackStart = 2.5;
    await writeWeeklyScore(path, seconds, stackStart);
    const wav = await readFile(path);
    assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
    assert.equal(wav.toString('ascii', 8, 16), 'WAVEfmt ');
    assert.equal(wav.readUInt16LE(22), 2);
    assert.equal(wav.readUInt32LE(24), 48000);
    assert.equal(wav.readUInt16LE(34), 16);
    assert.equal(wav.readUInt32LE(40), seconds * 48000 * 4);
    assert.equal(wav.length, wav.readUInt32LE(40) + 44);
    assert.equal(wav.readUInt32LE(wav.length - 4), 0);
    let peak = 0, lateral = 0, impact = 0;
    for (let frame = 0; frame < seconds * 48000; frame++) {
      const l = wav.readInt16LE(44 + 4 * frame), r = wav.readInt16LE(46 + 4 * frame);
      peak = Math.max(peak, Math.abs(l), Math.abs(r));
      lateral += Math.abs(l - r);
      const t = frame / 48000 - stackStart;
      if (t >= 0 && t < .06) impact = Math.max(impact, Math.abs(l + r) / 2);
    }
    assert.ok(peak < 29000 && impact > 12000 && lateral > 0);
    await assert.rejects(writeWeeklyScore(path, seconds, seconds), /timing/);
  });
});
