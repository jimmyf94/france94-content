export { weeklyCuts } from '../../../scripts/lib/weekly-reel-plan';

type Grid = { bpm: number; phase: number; start: number };
type Path = { frame: number; cost: number; previous?: Path };

// Keep the stats and original performance within about a quarter second of their
// original timing. Prefer a half beat to an abrupt change in playback rate.
const maxShift = 8;

function candidates(cut: number, interval: number, offset: number, strong: boolean) {
  // Keeping the existing cut is always possible, even for one-frame shots.
  const options = new Map<number, number>([[cut, 9]]);
  const quarter = interval / 4;
  const first = Math.floor((cut - maxShift - offset) / quarter);
  const last = Math.ceil((cut + maxShift - offset) / quarter);
  for (let i = first; i <= last; i++) {
    // Equivalent excerpts a whole beat apart should round the same on ties.
    const frame = Math.round(offset + i * quarter + 1e-9);
    if (Math.abs(frame - cut) > maxShift) continue;
    const penalty = i % 4 === 0 ? 0 : i % 2 === 0 ? (strong ? 2 : 1.2) : 5;
    options.set(frame, penalty + ((frame - cut) / maxShift) ** 2);
  }
  return options;
}

// All boundaries are absolute frame indices, excluding 0 and the end. Score
// the whole sequence so two cuts can't snap to the same beat or shrink a shot
// to a flash. Include the final shot when choosing the last cut.
export function syncCuts(originalCuts: number[], totalFrames: number, grid: Grid): number[] {
  if (!Number.isSafeInteger(totalFrames) || totalFrames < 1 || totalFrames > 30 * 600 ||
      !Array.isArray(originalCuts) || originalCuts.length >= totalFrames ||
      !Number.isFinite(grid?.bpm) || grid.bpm < 40 || grid.bpm > 240 ||
      !Number.isFinite(grid.phase) || grid.phase < 0 || grid.phase > 60 / grid.bpm + .001 ||
      !Number.isFinite(grid.start) || grid.start < 0 || grid.start > 86400) throw new Error('Invalid edit or beat grid');
  const interval = 1800 / grid.bpm;
  const offset = ((grid.phase - grid.start) * 30) % interval;
  let paths: Path[] = [{ frame: 0, cost: 0 }];
  let previousCut = 0;
  for (let i = 0; i <= originalCuts.length; i++) {
    const end = i === originalCuts.length;
    const cut = end ? totalFrames : originalCuts[i];
    if (!Number.isInteger(cut) || cut <= previousCut || (!end && cut >= totalFrames)) throw new Error('Invalid cut');
    const length = cut - previousCut;
    const nextLength = (originalCuts[i + 1] ?? totalFrames) - cut;
    // Prioritize the transition into or out of a longer shot (3+ master beats).
    const options = end ? new Map([[totalFrames, 0]]) :
      candidates(cut, interval, offset, Math.max(length, nextLength) >= 39);
    const next: Path[] = [];
    for (const [frame, penalty] of options) {
      if (!end && frame >= totalFrames) continue;
      let best: Path | undefined;
      for (const previous of paths) {
        const ratio = (frame - previous.frame) / length;
        if (ratio < 1 / 1.4 || ratio > 1.4) continue;
        const cost = previous.cost + penalty + 9 * Math.log(ratio) ** 2;
        if (!best || cost < best.cost) best = { frame, cost, previous };
      }
      if (best) next.push(best);
    }
    paths = next;
    previousCut = cut;
  }
  const cuts: number[] = [];
  for (let path = paths[0].previous; path?.previous; path = path.previous) cuts.push(path.frame);
  return cuts.reverse();
}
