'use client';

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { TimelineOverlay } from '@fr94/reel-timeline';
import css from './TimelineText.module.css';

type Font = NonNullable<TimelineOverlay['font']>;
type StyleProps = {
  cue: TimelineOverlay;
  patch: (values: Partial<TimelineOverlay>, batch?: string) => void;
};

const fonts = {
  sans: { label: 'Arial', family: 'Arial, "Liberation Sans", sans-serif' },
  serif: { label: 'Times New Roman', family: '"Times New Roman", "Liberation Serif", serif' },
  mono: { label: 'Courier New', family: '"Courier New", "Liberation Mono", monospace' },
  condensed: { label: 'Arial Condensed', family: 'Arial, "Liberation Sans", sans-serif' },
} satisfies Record<Font, { label: string; family: string }>;

const defaultOpacity = 0.8;
const defaultWidth = 4;

/** Match the renderer in 1080 × 1920 coordinates, independent of preview size. */
export function Caption({ cue }: { cue: TimelineOverlay }) {
  const { font = 'sans', text, size, y } = cue;
  const family = fonts[font].family;
  const squeeze = font === 'condensed' ? 0.75 : 1;
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const ctx = document.createElement('canvas').getContext('2d');
    if (!ctx) return;
    ctx.font = 'bold ' + size + 'px ' + family;
    setWidth(Math.max(...text.split('\n').map(line => ctx.measureText(line).width)) * squeeze);
  }, [text, size, family, squeeze]);

  const lines = text.split('\n');
  const fit = Math.min(1, 920 / Math.max(1, width));
  const lineHeight = size * fit * 1.16;
  const w = width * fit + 52;
  const h = lines.length * lineHeight + 28;
  const outline = cue.outline ? cue.outlineWidth ?? defaultWidth : 0;
  return (
    <svg className={css.caption} viewBox="0 0 1080 1920" aria-hidden="true">
      {cue.background && <rect x={540 - w/2} y={y - h/2} width={w} height={h} rx={14}
        fill={cue.background} fillOpacity={cue.backgroundOpacity ?? defaultOpacity} />}
      <g transform={'translate(540 ' + y + ') scale(' + squeeze + ' 1)'} fill={cue.color}
        fontFamily={family} fontSize={size * fit} fontWeight="bold" textAnchor="middle"
        stroke={outline ? cue.outline : 'none'} strokeWidth={outline * 2} strokeLinejoin="round"
        paintOrder="stroke fill" filter="drop-shadow(0 4px 5px rgb(0 0 0 / 85%))">
        {lines.map((line, i) => <text key={i} x="0"
          y={(i - (lines.length - 1) / 2) * lineHeight + size * fit * 0.34}>{line}</text>)}
      </g>
    </svg>
  );
}

function Slider({ name, value, min, max, unit = '', onChange }: {
  name: string; value: number; min: number; max: number; unit?: string;
  onChange: (value: number) => void;
}) {
  return (
    <label className={css.slider}>
      <span>{name}<output>{value}{unit}</output></span>
      <input type="range" min={min} max={max} value={value} aria-label={name}
        aria-valuetext={value + unit} onChange={e => onChange(e.target.valueAsNumber)} />
    </label>
  );
}

function Swatch({ name, value, onChange }: {
  name: string; value: string; onChange: (value: string) => void;
}) {
  return (
    <label className={css.swatch}>Colour
      <input type="color" value={value} title={value} aria-label={name + ' colour'}
        onChange={e => onChange(e.target.value)} />
    </label>
  );
}

function Effect({ cue, patch, type }: StyleProps & { type: 'background' | 'outline' }) {
  const savedColour = useRef('#000000');
  const colour = cue[type];
  const isBox = type === 'background';
  const name = isBox ? 'Background' : 'Outline';
  const setting = isBox ? cue.backgroundOpacity ?? defaultOpacity : cue.outlineWidth ?? defaultWidth;
  const enabled = !!colour && setting > 0;
  const key = cue.id + '-' + type;

  function toggle() {
    if (enabled) {
      savedColour.current = colour!;
      patch({ [type]: undefined });
    } else {
      const next = colour || savedColour.current;
      patch(isBox ? { background: next, backgroundOpacity: setting || defaultOpacity }
        : { outline: next, outlineWidth: setting || defaultWidth });
    }
  }

  return (
    <div className={css.effect}>
      <button className={css.toggle} type="button" aria-pressed={enabled} onClick={toggle}>
        {name}<span aria-hidden="true" />
      </button>
      {enabled && (
        <div className={css.row}>
          <Slider name={isBox ? 'Opacity' : 'Outline width'} unit={isBox ? '%' : ' px'}
            value={isBox ? Math.round(setting * 100) : setting} min={1} max={isBox ? 100 : 16}
            onChange={value => patch(isBox ? { backgroundOpacity: value / 100 }
              : { outlineWidth: value }, key + '-amount')} />
          <Swatch name={name} value={colour!} onChange={value => patch({ [type]: value }, key + '-colour')} />
        </div>
      )}
    </div>
  );
}

export function TextStyleFields({ cue, patch }: StyleProps) {
  const [text, setText] = useState(cue.text);
  useEffect(() => setText(cue.text), [cue.text]);
  const font = cue.font ?? 'sans';
  const tooLong = text.split('\n').length > 8;
  return (
    <div className={css.panel}>
      <textarea aria-label="Title" rows={3} value={text} maxLength={400}
        aria-invalid={tooLong} placeholder="Enter a title"
        onFocus={e => { if (text === 'New title') e.target.select(); }}
        onChange={e => {
          const value = e.target.value;
          setText(value);
          if (value.trim() && value.split('\n').length <= 8) patch({ text: value }, cue.id + '-text');
        }}
        onBlur={() => setText(cue.text)} />
      {tooLong && <p role="alert">Use up to eight lines per title.</p>}
      <div className={css.row}>
        <label className={css.field}>Font
          <select value={font} aria-label="Font" style={{ fontFamily: fonts[font].family }}
            onChange={e => patch({ font: e.target.value as Font })}>
            {Object.entries(fonts).map(([id, choice]) => (
              <option key={id} value={id} style={{ fontFamily: choice.family }}>{choice.label}</option>
            ))}
          </select>
        </label>
        <Swatch name="Text" value={cue.color} onChange={color => patch({ color }, cue.id + '-colour')} />
      </div>
      <div className={css.position}>
        <Slider name="Size" min={24} max={180} value={cue.size} onChange={size => patch({ size }, cue.id + '-size')} />
        <label className={css.field}>Placement
          <select value={cue.y} onChange={e => patch({ y: Number(e.target.value) })}>
            {![400, 960, 1420].includes(cue.y) && <option value={cue.y}>Custom</option>}
            <option value="400">Top</option><option value="960">Centre</option><option value="1420">Bottom</option>
          </select>
        </label>
      </div>
      <Slider name="Vertical position" min={0} max={1920} value={cue.y} onChange={y => patch({ y }, cue.id + '-y')} />
      <div className={css.effects}>
        <Effect type="background" cue={cue} patch={patch} />
        <Effect type="outline" cue={cue} patch={patch} />
      </div>
    </div>
  );
}
