import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { getEpidemicTrack, previewEpidemic, searchEpidemic } from './epidemic';
import { MusicError } from './types';

const actor = '6201671a-f27e-4e56-a356-2c0229094795';
const id = '1a8d1f60-398c-3cec-83bf-4ed5efd3b851';
const track = {
  id, title: 'Summit', mainArtists: ['Band'], featuredArtists: ['Guest'],
  images: { S: 'https://cdn.epidemicsound.com/art.jpg' },
  length: 140.5, bpm: 142, genres: [{ name: 'Drum & Bass' }], moods: ['Dark'],
};
const key = 'private-test-key';
const previewUrl = 'https://hls-storage.epidemicsite.com/hls/v1/example/master.m3u8?token=test';

function setup(t: TestContext, respond: (url: URL) => Response) {
  const previous = process.env.EPIDEMIC_SOUND_API_KEY;
  process.env.EPIDEMIC_SOUND_API_KEY = key;
  t.after(() => {
    if (previous === undefined) delete process.env.EPIDEMIC_SOUND_API_KEY;
    else process.env.EPIDEMIC_SOUND_API_KEY = previous;
  });
  const calls: { url: URL; init: RequestInit }[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    const url = new URL(input);
    calls.push({ url, init });
    return respond(url);
  });
  return calls;
}

test('semantic matches and popularity browsing do not open streams or expose credentials', async t => {
  const calls = setup(t, () => Response.json({
    tracks: [track, track, { id: '../x', title: 'invalid' }, { id: '6rUPerw2po', title: 'Late night' }],
  }));
  const term = 'Fast electronic drums for swim & run';
  const tracks = await searchEpidemic(term, actor);
  await searchEpidemic('  ', actor);
  assert.equal(calls.length, 2);
  const users = calls.map(({ url, init }) => {
    assert.equal(url.origin + url.pathname, 'https://api.epidemicsound.com/v0/tracks/search');
    assert.ok(!url.href.includes(actor) && !url.href.includes(key));
    assert.equal(init.redirect, 'error');
    assert.equal(init.cache, 'no-store');
    assert.equal(init.method, 'GET');
    const headers = new Headers(init.headers);
    assert.equal(headers.get('Authorization'), 'Bearer ' + key);
    const user = headers.get('x-partner-user-id');
    assert.match(user!, /^[0-9a-f]{64}$/);
    return user;
  });
  assert.equal(users[0], users[1]);
  assert.equal(calls[0].url.searchParams.get('term'), term);
  assert.equal(calls[0].url.searchParams.get('sort'), 'Relevance');
  assert.equal(calls[0].url.searchParams.get('order'), 'desc');
  assert.equal(calls[1].url.searchParams.get('sort'), 'Popularity');
  assert.equal(calls[1].url.searchParams.get('order'), 'desc');
  assert.equal(calls[1].url.searchParams.has('term'), false);
  assert.equal(tracks.length, 2);
  assert.deepEqual(tracks[0], {
    id, title: 'Summit', artist: 'Band, Guest', cover: track.images.S, provider: 'epidemic',
    durationMs: 140500, bpm: 142, tags: ['Drum & Bass', 'Dark'],
    openUrl: 'https://www.epidemicsound.com/music/tracks/' + id + '/',
  });
});

test('refresh looks up only the selected ID, ignoring mismatches and untrusted artwork', async t => {
  const calls = setup(t, () => Response.json([{ ...track, images: { S: 'https://cdn.epidemicsound.com.bad.invalid' } }]));
  assert.equal((await getEpidemicTrack(id, actor)).cover, undefined);
  assert.equal(calls[0].url.pathname + calls[0].url.search, '/v0/tracks/metadata?trackId=' + id);
  await assert.rejects(getEpidemicTrack('different', actor), { code: 'invalid' });
  await assert.rejects(previewEpidemic('a/../../x', actor), { code: 'invalid' });
  assert.equal(calls.length, 2);
});

test('on-demand HLS preview starts at the highlight for the Reel, never downloading a master', async t => {
  const expiresAt = new Date(Date.now() + 3600000).toISOString();
  const calls = setup(t, url => Response.json(url.pathname.endsWith('/stream')
    ? { url: previewUrl, expires: expiresAt } : { highlights: [{ from: 12780, to: 28780, duration: 16 }] }));
  assert.deepEqual(await previewEpidemic(id, actor, 15.53), { previewUrl, highlightMs: 12780, expiresAt });
  assert.deepEqual(calls.map(c => c.url.pathname + c.url.search), [
    '/v0/tracks/' + id + '/stream', '/v0/tracks/' + id + '/highlights?duration=16',
  ]);
});

test('stream works without highlights and only accepts a trusted HTTPS manifest', async t => {
  let url = previewUrl;
  setup(t, endpoint => endpoint.pathname.endsWith('/stream') ? Response.json({ url }) : new Response('', { status: 404 }));
  assert.equal((await previewEpidemic(id, actor)).highlightMs, undefined);
  url = 'https://fakeepidemicsite.com/hls/master.m3u8';
  await assert.rejects(previewEpidemic(id, actor), { code: 'unavailable' });
});

test('configuration and provider errors are actionable without leaking response data', async t => {
  let status = 402;
  const calls = setup(t, () => new Response(key, { status }));
  await assert.rejects(previewEpidemic(id, actor), /preview credits/);
  for (const [http, code] of [[401, 'forbidden'], [429, 'rate_limit'], [503, 'unavailable'], [200, 'unavailable']] as const) {
    status = http;
    await assert.rejects(searchEpidemic('bass', actor), (e: unknown) =>
      e instanceof MusicError && e.code === code && !e.message.includes(key));
  }
  delete process.env.EPIDEMIC_SOUND_API_KEY;
  await assert.rejects(searchEpidemic('bass', actor), { code: 'unconfigured' });
  assert.equal(calls.length, 6);
});
