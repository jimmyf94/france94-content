import assert from 'node:assert/strict';
import test from 'node:test';
import { analyzeBeats } from './beats';

function dance(bpm: number, phase: number, duration: number, rate: number, strength = .65) {
  const period = 60 / bpm;
  const samples = new Float32Array(Math.round(duration * rate));
  let seed = 41;
  for (let i = 0; i < samples.length; i++) {
    const time = i / rate;
    const beat = Math.floor((time - phase) / period);
    const t = time - phase - beat * period;
    seed = (1664525 * seed + 1013904223) >>> 0;
    const noise = seed / 2 ** 31 - 1;
    // Drop some kicks, add offbeat hi-hats and a sustained note.
    const kick = beat % 13 === 4 ? 0 : strength * Math.exp(-t * 13) * Math.sin(2 * Math.PI * (88 - 80 * t) * t);
    const hat = .32 * noise * Math.exp(-65 * ((t + period / 2) % period));
    samples[i] = kick + hat + .12 * Math.sin(2 * Math.PI * 330 * time);
  }
  return samples;
}

for (const [bpm, phase, seconds, rate] of [
  [88, .61, 20, 8000], [120, .18, 30, 11025], [139, .04, 15.53, 12000],
  [173.45, .19, 90, 8000], [126, 0, 16, 44100],
]) {
  test(`beat grid follows ${bpm} BPM at ${rate} Hz including the final cut`, () => {
    const result = analyzeBeats(dance(bpm, phase, seconds, rate), rate);
    assert.ok(Math.abs(result.bpm - bpm) < .15, `detected ${result.bpm} BPM`);
    const period = 60 / result.bpm;
    assert.ok(result.phase >= 0 && result.phase < period);
    const delta = Math.abs(result.phase - phase);
    const drift = Math.abs(seconds * (result.bpm / bpm - 1));
    assert.ok(Math.min(delta, Math.abs(delta - period)) + drift < 1 / 30, `phase ${result.phase}, drift ${drift}`);
    assert.ok(result.confidence > .4 && result.confidence <= 1);
    assert.equal(result.duration, seconds);
    assert.equal(result.waveform.length, 300);
    assert.ok(result.waveform.every(v => v >= 0 && v <= 1));
    assert.equal(Math.max(...result.waveform), 1);
  });
}

test('recovers a weak kick in a noisy mix and flags unmetered noise', () => {
  const mix = dance(128, .15, 30, 12000, .24);
  let seed = 59;
  const hiss = Float32Array.from(mix, () => {
    seed = (1664525 * seed + 1013904223) >>> 0;
    return (seed / 2 ** 31 - 1) * .2;
  });
  assert.ok(analyzeBeats(hiss, 12000).confidence < .25);
  const beat = analyzeBeats(mix.map((sample,i) => sample + hiss[i]), 12000);
  assert.ok(Math.abs(beat.bpm - 128) < .1);
  assert.ok(Math.abs(beat.phase - .15) < .02);
  assert.ok(beat.confidence > .25);
});

test('safe fallback for silence, short clips and invalid PCM', () => {
  for (const pcm of [new Float32Array(), new Float32Array(40000), new Float32Array(30000).fill(NaN), dance(120, .16, 1, 8000)]) {
    const result = analyzeBeats(pcm, 8000);
    assert.equal(result.confidence, 0);
    assert.equal(result.bpm, 120);
    assert.equal(result.phase, 0);
    assert.ok(result.waveform.every(Number.isFinite));
  }
  assert.throws(() => analyzeBeats(new Float32Array(), 0), /sample rate/);
});
