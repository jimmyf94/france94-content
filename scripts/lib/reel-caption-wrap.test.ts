import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';
import sharp from 'sharp';
import { renderCaption } from './reel-caption.js';
import { fontUrl } from './reel-fonts.js';
import type { TimelineOverlay } from './reel-timeline.js';
import { wrapCaption } from './reel-wrap.js';

const wasm = () => readFile(createRequire(import.meta.url).resolve('@resvg/resvg-wasm/index_bg.wasm'));
const face = readFile(new URL('../../web/public' + fontUrl('poppins',700),import.meta.url));
const cue: TimelineOverlay = {
  id:'title', kind:'text', start:0, end:120, size:102, y:1209, color:'#ffffff',
  font:'poppins', weight:700, text:'Il reste combien de kilomètres à courir ?',
};
async function preview(patch: Partial<TimelineOverlay> = {}) {
  return renderCaption({...cue,...patch},await face,wasm);
}

test('soft breaks keep French punctuation, nonbreaking spaces and amounts together', () => {
  const width = (line: string) => line.length;
  assert.deepEqual(wrapCaption('Je suis ici ? Oui !',11,width),['Je suis','ici ? Oui !']);
  assert.deepEqual(wrapCaption('Coût : 3 000 €',10,width),['Coût :','3 000 €']);
  assert.deepEqual(wrapCaption('Le « défi » : 94\u00a0jours',10,width),['Le','« défi » :','94 jours']);
  assert.deepEqual(wrapCaption('Avant 94\u202fkm\n\nAprès',9,width),['Avant','94 km','','Après']);
  assert.deepEqual(wrapCaption('Impossible !',4,width),['Impo','ssib','le !']);
  assert.deepEqual(wrapCaption('cafe\u0301ine',4,width),['caf','e\u0301in','e']);
});

test('automatic Poppins lines render the same pixels as the exact manual breaks', async () => {
  const auto = await preview();
  const manual = await preview({wrap:false,text:'Il reste combien\nde kilomètres à\ncourir ?'});
  assert.deepEqual(auto,manual);
  assert.ok(auto.boxHeight && auto.boxTop && auto.boxTop+auto.boxHeight/2 === cue.y);
  const disabled = await preview({wrap:false});
  assert.ok(disabled.boxHeight! < auto.boxHeight / 3);
  const narrow = await preview({boxWidth:620});
  assert.ok(narrow.boxHeight! > auto.boxHeight);
});

test('wrapping uses shaped glyph widths and tracking while preserving hard line breaks', async () => {
  const thin = await preview({text:'iii iii',boxWidth:360});
  const wide = await preview({text:'WWW WWW',boxWidth:360});
  const tracked = await preview({text:'iii iii',boxWidth:360,letterSpacing:32});
  const hard = await preview({text:'iii\n\niii',boxWidth:920});
  assert.ok(wide.boxHeight! > thin.boxHeight!);
  assert.ok(tracked.boxHeight! > thin.boxHeight!);
  assert.ok(hard.boxHeight! > tracked.boxHeight!);
});

test('long text reflows inside the frame and handles use absolute Reel coordinates', async () => {
  for (const y of [0,1920]) {
    const image = await preview({text:'Dénia '.repeat(16).trim(),y,boxWidth:370,size:160,
      background:'#df2020',outline:'#111111',outlineWidth:5});
    assert.ok(image.boxTop! > 0 && image.boxTop! + image.boxHeight! < 1920);
    assert.ok(image.top % 2 === 0 && image.height % 2 === 0);
    const pixels = await sharp(image.png).extractChannel('alpha').raw().toBuffer();
    const first = image.top+Math.floor(pixels.findIndex(v=>v>128)/1080);
    const last = image.top + image.height - 1 - Math.floor(pixels.reverse().findIndex(v=>v>128)/1080);
    assert.ok(first>0 && last<1919);
    assert.ok(Math.abs(first-image.boxTop!)<2 && Math.abs(last-image.boxTop!-image.boxHeight!)<2);
  }
});
