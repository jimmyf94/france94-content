import type { TimelineOverlay } from './reel-timeline.js';

export type ReelGradient = NonNullable<TimelineOverlay['gradient']>;
export const DEFAULT_GRADIENT: ReelGradient = {
  from: '#000000', to: '#000000', fromOpacity: 0.75, toOpacity: 0, direction: 'up', extent: 60,
};

function rgb(hex: string) {
  return [1, 3, 5].map(i => Number.parseInt(hex.slice(i, i + 2), 16));
}

// An axis-aligned fade has the same pixels along one axis. Paint this strip
// in both consumers, avoiding browser/FFmpeg differences in interpolation.
export function gradientStrip(g: ReelGradient = DEFAULT_GRADIENT) {
  const horizontal = g.direction === 'right' || g.direction === 'left';
  const reverse = g.direction === 'up' || g.direction === 'left';
  const length = horizontal ? 1080 : 1920;
  const from = rgb(g.from), to = rgb(g.to);
  const pixels = new Uint8ClampedArray(length * 4);
  for (let i = 0; i < length; i++) {
    const distance = reverse ? length - 1 - i : i;
    const t = Math.min(1, distance * 100 / ((length - 1) * g.extent));
    // Premultiply the stops to avoid a dark fringe when a colour fades
    // into a fully transparent stop of a different hue.
    const a = g.fromOpacity * (1 - t), b = g.toOpacity * t;
    const alpha = a + b;
    if (!alpha) continue;
    for (let ch = 0; ch < 3; ch++) {
      pixels[4*i + ch] = (from[ch]! * a + to[ch]! * b) / alpha;
    }
    pixels[4*i + 3] = 255 * alpha;
  }
  return { pixels, width: horizontal ? length : 1, height: horizontal ? 1 : length };
}
