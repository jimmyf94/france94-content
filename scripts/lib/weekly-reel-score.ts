import { writeFile } from 'node:fs/promises';

const rate = 48_000;
const tau = Math.PI * 2;
const hz = (note: number) => 440 * 2 ** ((note - 69) / 12);
const ramp = (t: number) => Math.min(1, Math.max(0, t));

// Two-second measures at 120 BPM. Keep the low voice centred. The recap
// opens out into F major and lets the last chord ring under the totals.
const build = [
  [38, 53, 57, 60, 64], [34, 53, 57, 60, 62],
  [33, 53, 55, 60, 65], [36, 52, 55, 60, 62],
];
const release = [[29, 53, 57, 60, 67], [36, 52, 55, 60, 64], [34, 53, 57, 60, 65], [29, 53, 57, 60, 64]];

/** Original instrumental bed. Only the time of the animation controls the transition. */
export async function writeWeeklyScore(path: string, seconds: number, stackStart: number): Promise<void> {
  if (!(seconds > 0 && seconds <= 90 && stackStart >= 0 && stackStart < seconds)) {
    throw new Error('Invalid weekly score timing');
  }
  const frames = Math.round(seconds * rate);
  const left = new Float32Array(frames), right = new Float32Array(frames);
  const { sin, exp } = Math;
  let seed = 94;
  const noise = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2147483648 - 1;

  function voice(at: number, duration: number, gain: number, pan: number, wave: (t: number) => number) {
    const start = Math.round(at * rate);
    const end = Math.min(frames, start + Math.round(duration * rate));
    const l = gain * Math.sqrt(1 - pan), r = gain * Math.sqrt(1 + pan);
    for (let i = Math.max(0, start); i < end; i++) {
      const t = (i - start) / rate;
      const sample = wave(t) * ramp(t / .002) * ramp((duration - t) / .025);
      left[i] += l * sample;
      right[i] += r * sample;
    }
  }

  // Felt attack, slightly stretched partials and a quieter sympathetic string.
  function strike(at: number, note: number, gain: number, pan: number) {
    const w = tau * hz(note) / 2;
    voice(at, 2.4, gain, pan, t => {
      const x = t * w + .1 * (1 - exp(-80 * t));
      return ramp(t / .004) * ((sin(x) + .58 * sin(x * 1.003)) * exp(-2 * t)
        + (.65 * sin(x * 2.001) + .49 * sin(x * 3.006)) * exp(-3.3 * t)
        + (.49 * sin(x * 5.025) + .27 * sin(x * 7.07)) * exp(-9 * t)
        + .37 * noise() * exp(-75 * t));
    });
  }

  // Two low-pass filters carve the same noise into soft brush strokes or a swell.
  function brush(at: number, length: number, level: number, pan: number, swell = false) {
    let fast = 0, slow = 0;
    voice(at, length, level, pan, t => {
      const u = t / length;
      fast += (noise() - fast) * (swell ? .04 + u * .32 : .45);
      slow += (fast - slow) * .17;
      return (fast - slow) * (swell ? u ** 2 : exp(-5 * u));
    });
  }

  function drum(at: number, level: number, decay = 10) {
    voice(at, 6 / decay, level, 0, t => {
      const x = tau * (49 * t + 2.2 * (1 - exp(-52 * t)));
      return exp(-decay * t) * (sin(x) + .36 * sin(2.11 * x) + .21 * noise() * exp(-88 * t));
    });
  }

  function measure(at: number, chord: number[], length: number, recap: boolean) {
    const rise = ramp(at / Math.max(1, stackStart - 2));
    const bass = tau * hz(chord[0]);
    voice(at, length + .24, .18, 0, t =>
      ramp(t / .13) * ramp((length + .24 - t) / .39) * (.8 + .2 * sin(2 * tau * t)) *
      (sin(t * bass) + .46 * sin(2 * t * bass) + .18 * sin(3 * t * bass)));

    chord.slice(1).forEach((note, i) => {
      const w = tau * hz(note);
      for (const side of [-1, 1]) {
        voice(at, length + .85, .035, side * .76, t => {
          const x = t * w * (1 + side * (.0011 + i * .00035)) + .24 * sin(3 * t + i);
          return ramp(t / (.3 + i * .07)) * ramp((length + .85 - t) / 1.05) *
            (sin(x) + .4 * sin(2 * x) + .19 * sin(3 * x) + .1 * sin(4 * x) + .06 * sin(5 * x));
        });
      }
    });

    if (recap && length < .8) return;
    const stop = at + length - (recap ? .45 : .08);
    const hit = (t: number) => at + t < Math.min(stop, recap ? seconds - 1.05 : stackStart - .4);
    if (hit(0) && at !== stackStart) drum(at, recap ? .49 : .69);
    if (hit(.75)) strike(at + .75, chord[2] + 12, .076, .32);
    if (!recap) {
      if (hit(1)) {
        drum(at + 1, .49);
        brush(at + 1.012, .36, .24, -.20);
        brush(at + 1.039, .19, .21, .22);
      }
      if (rise > .25 && hit(1.75)) drum(at + 1.75, .32, 15);
      for (let i = 0; i < 8; i++) {
        const t = i / 4 + (i % 2 ? .012 : 0);
        if (hit(t) && (i % 2 || rise > .5)) brush(at + t, .12, (.05 + rise * .1) * (i % 2 ? 1 : .45), .52 * sin(i));
      }
    }
    if (hit(.04)) strike(at + .04, chord[4] + 12, recap ? .12 : .092, -.26);
    if (hit(1.25)) strike(at + 1.25, chord[recap ? 1 : 3] + 12, .067, .41);
  }

  for (let at = 0; at < stackStart; at += 2) {
    measure(at, build[at / 2 % build.length], Math.min(2, stackStart - at), false);
  }
  for (let side of [-1, 1]) brush(stackStart - 1.24, 1.24, .19, side * .7, true);
  drum(stackStart, .9, 4);
  brush(stackStart, 1.6, .19, .1);
  for (let i = 0; stackStart + i * 2 < seconds; i++) {
    const at = stackStart + i * 2;
    measure(at, release[Math.min(i, release.length - 1)], Math.min(2, seconds - at), true);
  }

  // Stagger the early reflections and darken each pass through the room.
  for (const [channel, delay] of [[left, 2341], [right, 2897], [left, 3983], [right, 4721]] as const) {
    let reflection = 0;
    for (let i = delay; i < frames; i++) {
      reflection += .35 * (channel[i - delay] - reflection);
      channel[i] += .22 * reflection;
    }
  }
  const wav = Buffer.alloc(44 + 4 * frames);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(2, 22);
  wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(rate * 4, 28);
  wav.writeUInt16LE(4, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(4 * frames, 40);
  for (const [channel, samples] of [left, right].entries()) {
    for (let i = 0; i < frames; i++) {
      const envelope = ramp(i / rate / .006) * ramp((frames - 1 - i) / rate / .92);
      const value = .87 * Math.tanh(samples[i] * .94) * envelope;
      wav.writeInt16LE(Math.round(32767 * value), 44 + 4 * i + channel * 2);
    }
  }
  await writeFile(path, wav);
}
