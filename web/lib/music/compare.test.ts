import assert from 'node:assert/strict';
import test from 'node:test';
import { compareTracks, titlesOnly } from './compare';
import { comparisonRefs } from './comparison-refs';
import { musicBrief } from './match';

const brief = musicBrief([{activity:'bike', visual_summary:null}, {activity:'run', visual_summary:'night'}]);

test('links apply only to the same render and contain at most three valid distinct IDs per provider', () => {
  const search = '?v=4&music=compare&ig=33,33,22,no,11,44&es=abc,../bad,222,333,444';
  assert.deepEqual(comparisonRefs(search, 4), { instagram: ['33','22','11'], epidemic: ['abc','222','333'] });
  assert.equal(comparisonRefs(search, 5), undefined);
  assert.equal(comparisonRefs('?v=4&ig=333', 4), undefined);
});

test('three distinct playable matches per catalogue, tempo and trend priority, no playback or exports', async t => {
  const old = { ...process.env };
  Object.assign(process.env, {
    INSTAGRAM_GRAPH_ACCESS_TOKEN: 'graph-credential', INSTAGRAM_BUSINESS_ACCOUNT_ID: '12345',
    EPIDEMIC_SOUND_API_KEY: 'test-key',
  });
  t.after(() => { for (const k of ['INSTAGRAM_GRAPH_ACCESS_TOKEN','INSTAGRAM_BUSINESS_ACCOUNT_ID','EPIDEMIC_SOUND_API_KEY']) {
    if (old[k] === undefined) delete process.env[k]; else process.env[k] = old[k];
  } });
  const calls: string[] = [];
  const sound = (id: string) => ({
    audio_id: id, title: 'IG ' + id, display_artist: 'Artist ' + id,
    download_url: id === '8' ? null : 'https://scontent.cdninstagram.com/' + id + '?secret=abc',
    duration_in_ms: id === '7' ? 13500 : 160000,
  });
  const tracks = [140,139,139,137].map((bpm,i) => ({
    id: 'song' + i, bpm, title: 'ES ' + i, mainArtists: ['Artist ' + i], length: 60,
  }));
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    const url = new URL(input);
    calls.push(url.pathname);
    assert.equal(init.method, 'GET');
    if (url.pathname.endsWith('/ig_audio')) return Response.json({
      audio: (url.searchParams.has('search_query') ? ['8','7','11','22','33'] : ['22','44']).map(sound),
    });
    if (url.pathname.endsWith('/search')) {
      assert.equal(url.searchParams.get('bpmMin'), '137');
      assert.equal(url.searchParams.get('bpmMax'), '141');
      return Response.json({tracks});
    }
    if (url.pathname.endsWith('/metadata')) return Response.json(tracks.filter(track => track.id === url.searchParams.get('trackId')));
    return Response.json(sound(url.pathname.split('/').pop()!));
  });
  const result = await compareTracks(brief, 15.53, 'reviewer');
  assert.equal(calls.length, 3);
  assert.deepEqual(result.instagram.tracks.map(t=>t.id), ['22','11','44']);
  assert.deepEqual(result.instagram.tracks[0].tags, ['Trending']);
  assert.deepEqual(result.epidemic.tracks.map(t=>t.id), ['song1','song2','song0']);
  assert.doesNotMatch(JSON.stringify(titlesOnly(result)), /secret|https:|abc|reviewer|credential|previewUrl/);
  const fixed = await compareTracks(brief, 15.53, 'reviewer', {instagram:['33','22','11'],epidemic:['song3','song2','song1']});
  assert.deepEqual(fixed.instagram.tracks.map(t=>t.id), ['33','22','11']);
  assert.deepEqual(fixed.epidemic.tracks.map(t=>t.id), ['song3','song2','song1']);
  assert.equal(calls.length, 9);
  const instagramOnly = await compareTracks(brief, 15.53, 'reviewer', {instagram:['33','22','11'],epidemic:['song3']}, true);
  assert.deepEqual(instagramOnly.instagram, fixed.instagram);
  assert.deepEqual(instagramOnly.epidemic, { tracks: [] });
  assert.equal(calls.length, 12);
  delete process.env.EPIDEMIC_SOUND_API_KEY;
  const partial = await compareTracks(brief, 15.53);
  assert.equal(partial.instagram.tracks.length, 3);
  assert.equal(partial.epidemic.tracks.length, 0);
  assert.match(partial.epidemic.error!, /API_KEY/);
  assert.ok(calls.every(path => !/stream|download|publish/.test(path)));
});
