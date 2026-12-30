'use client';

import { useEffect, useRef, useState } from 'react';
import type { TimelineOverlay } from '@fr94/reel-timeline';
import { TimelineFontPicker } from './TimelineFontPicker';
import css from './TimelineText.module.css';

type StyleProps = {
  cue: TimelineOverlay;
  patch: (values: Partial<TimelineOverlay>, batch?: string) => void;
};

const defaultOpacity = 0.8;
const defaultWidth = 4;

function Slider({ name, value, min, max, step = 1, unit = '', onChange }: {
  name: string; value: number; min: number; max: number; step?: number; unit?: string;
  onChange: (value: number) => void;
}) {
  return (
    <label className={css.slider}>
      <span>{name}<output>{value}{unit}</output></span>
      <input type="range" min={min} max={max} step={step} value={value} aria-label={name}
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
      {tooLong && <p role="alert">Use up to eight manual lines per title.</p>}
      <div className={css.position}>
        <Slider name="Box width" min={200} max={1000} value={cue.boxWidth ?? 920} unit=" px"
          onChange={boxWidth => patch({ boxWidth }, cue.id + '-width')} />
        <label className={css.field}>Text flow
          <select value={cue.wrap === false ? 'fit' : 'wrap'} onChange={e => patch({ wrap: e.target.value === 'wrap' })}>
            <option value="wrap">Wrap</option>
            <option value="fit">Shrink</option>
          </select>
        </label>
      </div>
      {cue.text.includes('\n') && <button type="button" title="Remove manual line breaks and wrap to the box"
        onClick={() => patch({ text: cue.text.replace(/[ \t]*\n[ \t]*/g, ' '), wrap: true })}>Join lines</button>}
      <TimelineFontPicker cue={cue} patch={patch}>
        <Swatch name="Text" value={cue.color} onChange={color => patch({ color }, cue.id + '-colour')} />
      </TimelineFontPicker>
      <div className={css.position}>
        <Slider name="Size" min={24} max={180} value={cue.size} onChange={size => patch({ size }, cue.id + '-size')} />
        <label className={css.field}>Placement
          <select value={cue.y} onChange={e => patch({ y: Number(e.target.value) })}>
            {![400, 960, 1420].includes(cue.y) && <option value={cue.y}>Custom</option>}
            <option value="400">Top</option><option value="960">Centre</option><option value="1420">Bottom</option>
          </select>
        </label>
      </div>
      <div className={css.spacing}>
        <Slider name="Letter spacing" min={-10} max={32} step={0.5} value={cue.letterSpacing ?? 0} unit=" px"
          onChange={letterSpacing => patch({ letterSpacing }, cue.id + '-spacing')} />
        <Slider name="Line height" min={70} max={200} value={Math.round((cue.lineHeight ?? 1.16) * 100)} unit="%"
          onChange={value => patch({ lineHeight: value / 100 }, cue.id + '-leading')} />
      </div>
      <Slider name="Vertical position" min={0} max={1920} value={cue.y} onChange={y => patch({ y }, cue.id + '-y')} />
      <div className={css.effects}>
        <Effect type="background" cue={cue} patch={patch} />
        <Effect type="outline" cue={cue} patch={patch} />
      </div>
    </div>
  );
}
