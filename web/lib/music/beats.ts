/** Phase and duration are in seconds, relative to the beginning of this preview. */
export type BeatAnalysis = {
  bpm: number; phase: number; confidence: number; waveform: number[]; duration: number;
};

type Onset = { time: number; strength: number };

// Use attacks across the mix, with extra weight on bass drums. Differencing
// short overlapping windows suppresses sustained notes and slow volume changes.
function envelope(samples: Float32Array, rate: number, waveform: number[]) {
  const hop = Math.round(rate * .005);
  const lowPass = 1 - Math.exp(-2 * Math.PI * 140 / rate);
  const energy = new Float32Array(Math.ceil(samples.length / hop));
  const attacks = new Float32Array(energy.length);
  let low = 0, lastBass = 0, lastFull = 0;
  for (let k = 0; k < energy.length; k++) {
    let bass = 0, full = 0;
    for (let i = k * hop; i < Math.min(samples.length, (k + 1) * hop); i++) {
      const sample = Number.isFinite(samples[i]) ? samples[i] : 0;
      low += lowPass * (sample - low);
      bass += low * low;
      full += sample * sample;
    }
    energy[k] = (Math.sqrt(bass + lastBass) + .65 * Math.sqrt(full + lastFull)) / Math.sqrt(2 * hop);
    lastBass = bass;
    lastFull = full;
    const bin = Math.floor(k * waveform.length / energy.length);
    waveform[bin] = Math.max(waveform[bin], Math.sqrt(full / hop));
    if (k >= 4) {
      const baseline = (energy[k - 2] + energy[k - 3] + energy[k - 4]) / 3;
      attacks[k] = Math.max(0, energy[k] - 1.15 * baseline);
    }
  }
  const peak = Math.max(...waveform);
  if (peak < .00001) return [];
  for (let i = 0; i < waveform.length; i++) waveform[i] = Math.round(waveform[i] / peak * 1000) / 1000;

  const onsets: Onset[] = [];
  for (let k = 0; k < attacks.length; k++) {
    if (attacks[k] < peak * .025) continue;
    const adjacent = attacks.subarray(Math.max(0, k - 9), k + 10);
    if (adjacent.some(other => other > attacks[k])) continue;
    onsets.push({ time: (k - 1) * hop / rate, strength: attacks[k] / peak });
    k += 9;
  }
  return onsets;
}

export function analyzeBeats(samples: Float32Array, sampleRate: number): BeatAnalysis {
  if (!Number.isFinite(sampleRate) || sampleRate < 1000) throw new RangeError('Invalid audio sample rate');
  const duration = samples.length / sampleRate;
  const waveform = Array<number>(300).fill(0);
  const onsets = envelope(samples, sampleRate, waveform);
  const fallback = { duration, waveform, bpm: 120, phase: 0, confidence: 0 };
  if (duration < 2 || onsets.length < 4) return fallback;

  // Limit the influence of a single extremely loud transient. Fold the attacks
  // over each candidate period. A narrow, recurring peak determines both the
  // tempo and the offset, including when a track starts between beats.
  const strengths = onsets.map(o => o.strength).sort((a,b) => a - b);
  const accent = strengths[Math.floor(strengths.length * .9)];
  for (const o of onsets) o.strength = Math.min(1.25, o.strength / accent);
  const bins = new Float64Array(Math.round(60 / 75 / .005));
  let bpm = 120, phase = 0, best = 0, hits = 0;
  function scan(from: number, to: number, step: number) {
    for (let candidate = from; candidate <= to; candidate += step) {
      const tempo = candidate / 100;
      const period = 60 / tempo;
      const size = Math.round(period / .005);
      bins.fill(0);
      for (const {time, strength} of onsets) {
        const index = time / period * size;
        const left = Math.floor(index);
        bins[left % size] += strength * (1 - (index - left));
        bins[(left + 1) % size] += strength * (index - left);
      }
      // Weight by the square root of the beat count to penalize both
      // half-time grids that miss kicks and double-time grids with empty beats.
      const penalty = Math.sqrt(tempo);
      for (let j = 0; j < size; j++) {
        let weight = bins[j];
        for (let d = 1; d <= 5; d++) {
          weight += (1 - d * d / 36) * (bins[(j + d) % size] + bins[(j + size - d) % size]);
        }
        if (weight / penalty <= best) continue;
        best = weight / penalty;
        hits = weight;
        bpm = tempo;
        phase = j * period / size;
      }
    }
  }
  // Search more densely on long tracks to keep accumulated drift below a frame.
  const stride = Math.max(1, Math.min(10, Math.floor(400 / duration)));
  scan(7500, 19000, stride);
  const center = Math.round(bpm * 100);
  if (stride > 1) scan(Math.max(7500, center - stride), Math.min(19000, center + stride), 1);
  const period = 60 / bpm;
  // The smoothing kernel covers ~40ms. Subtract the votes we'd expect to land
  // on a beat by chance, so dense, unmetered sounds score poorly.
  const expected = onsets.reduce((sum,o) => sum + o.strength, 0) * .04 / period;
  const confidence = Math.max(0, Math.min(1, (hits - expected) * period / duration));
  return { duration, waveform, bpm, phase, confidence };
}
