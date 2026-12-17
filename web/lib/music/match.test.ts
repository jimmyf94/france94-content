import assert from 'node:assert/strict';
import test from 'node:test';

import { musicBrief } from './match';

const source = (activity: string, visual_summary: string | null = null) => ({ activity, visual_summary });

test('default, single and mixed disciplines give deterministic music suggestions', () => {
  assert.match(musicBrief().query, /triathlon/);
  assert.match(musicBrief([source('bike')]).query, /techno.*cycling/);
  assert.match(musicBrief([source('run')]).query, /breakbeat.*running/);
  assert.match(musicBrief([source('swim', 'Laps in an indoor pool')]).query, /Liquid drum and bass.*swimming/);
  const mixed = [source('run'), source('bike'), source('bike')];
  assert.match(musicBrief(mixed).query, /cycling & running/);
  assert.deepEqual(musicBrief(mixed), musicBrief(mixed.reverse()));
});

test('French and English scene descriptions change suggestions for the same sport', () => {
  const match = (description: string) => musicBrief([source('bike', description)]);
  assert.deepEqual(match('Vélo sur home-trainer'), match('Indoor training on Zwift'));
  assert.match(match('Paysage de montagne').query, /cinematic/);
  assert.match(match('Intervals on Zwift').query, /immediate drop/);
  assert.match(match('À la tombée de la nuit').query, /Dark electronic/);
  assert.match(match('Home trainer').query, /relentless kick/);
});

test('private strings never enter search terms and repetition does not outweigh other videos', () => {
  const scenery = source('run', 'Sunrise on a mountain');
  const result = musicBrief([scenery, scenery, source('run', 'sprint '.repeat(30) + 'private@mail.test')]);
  assert.deepEqual(result, musicBrief([scenery]));
  for (const activity of ['__proto__', 'constructor', 'France94 private']) {
    assert.deepEqual(musicBrief([source(activity, 'Send https://private.test and ID 42')]), musicBrief());
  }
});
