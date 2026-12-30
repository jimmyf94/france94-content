'use client';

import { useLayoutEffect, useRef } from 'react';
import { DEFAULT_GRADIENT, gradientStrip, type ReelGradient } from '@fr94/reel-gradient';
import type { TimelineOverlay } from '@fr94/reel-timeline';
import css from './TimelineGradient.module.css';

type Props = {
  cue: TimelineOverlay;
  patch: (values: Partial<TimelineOverlay>, batch?: string) => void;
};

const colours = [
  ['Black', '#000000'], ['Bleu nuit', '#0e1b33'], ['Eau libre', '#1f5fad'],
  ['Arrivée', '#af161a'], ['Parcours', '#2a8a5c'], ['Craie', '#f5f1ea'],
] as const;
const directions = {
  up: 'Bottom to top', down: 'Top to bottom', right: 'Left to right', left: 'Right to left',
} as const;

export function GradientPreview({ cue, visible }: { cue: TimelineOverlay; visible: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useLayoutEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const { pixels, width, height } = gradientStrip(cue.gradient);
    canvas.width = width;
    canvas.height = height;
    canvas.getContext('2d')?.putImageData(new ImageData(pixels, width, height), 0, 0);
  }, [cue.gradient, visible]);
  return visible ? <canvas ref={ref} className={css.preview} aria-hidden="true" /> : null;
}

function Percent({ name, value, min = 0, onChange }: {
  name: string; value: number; min?: number; onChange: (value: number) => void;
}) {
  return <label className={css.field}>
    <span>{name}<output>{value}%</output></span>
    <input type="range" min={min} max="100" step="1" value={value}
      aria-label={name} aria-valuetext={value + '%'} onChange={e => onChange(e.target.valueAsNumber)} />
  </label>;
}

export function GradientInspector({ cue, patch }: Props) {
  const value = cue.gradient ?? DEFAULT_GRADIENT;
  const change = (updates: Partial<ReelGradient>, key?: string) =>
    patch({ gradient: { ...value, ...updates } }, key && cue.id + '-gradient-' + key);
  function stop(side: 'from' | 'to') {
    const label = side === 'from' ? 'Start' : 'End';
    const opacity = side === 'from' ? 'fromOpacity' : 'toOpacity';
    return <div className={css.stop}>
      <label className={css.field}>Colour
        <input type="color" aria-label={label + ' colour'} title={value[side]} value={value[side]}
          onChange={e => change({ [side]: e.target.value }, side)} />
      </label>
      <Percent name={label + ' opacity'} value={Math.round(100 * value[opacity])}
        onChange={n => change({ [opacity]: n/100 }, opacity)} />
    </div>;
  }
  return <div className={css.panel}>
    <div className={css.field}>
      <span>Fade presets</span>
      <div className={css.presets}>
        {colours.map(([label, colour]) => <button key={colour} type="button" aria-label={label + ' fade'}
          title={label + ' · Fade to transparent'}
          aria-pressed={value.from.toLowerCase() === colour && value.toOpacity === 0 && value.fromOpacity > 0}
          style={{ backgroundColor: colour }}
          onClick={() => change({ from: colour, to: colour, fromOpacity: value.fromOpacity || 0.75, toOpacity: 0 })} />)}
      </div>
    </div>
    <label className={css.field}>Direction
      <select value={value.direction} onChange={e => change({ direction: e.target.value as ReelGradient['direction'] })}>
        {Object.entries(directions).map(([id, name]) => <option value={id} key={id}>{name}</option>)}
      </select>
    </label>
    <Percent name="Fade length" value={value.extent} min={1} onChange={extent => change({ extent }, 'extent')} />
    {stop('from')}
    {stop('to')}
    <button type="button" onClick={() => patch({ gradient: { ...DEFAULT_GRADIENT } })}>Reset gradient</button>
  </div>;
}
