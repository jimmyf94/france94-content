import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { getInstagramAudio, searchInstagram } from './instagram';
import { MusicError } from './types';

const token = 'mock-graph-secret';
const id = '98765432101234567';
const preview = 'https://scontent.ftls1-1.fna.fbcdn.net/example.mp4?oh=signed';
const cover = 'https://scontent.cdninstagram.com/example.jpg';
const link = 'https://www.instagram.com/reels/audio/' + id + '/';

function setup(t: TestContext, response: () => Response) {
  const env = {
    INSTAGRAM_GRAPH_ACCESS_TOKEN: token, INSTAGRAM_BUSINESS_ACCOUNT_ID: '12345',
    INSTAGRAM_GRAPH_API_VERSION: 'v26.0',
  };
  for (const [name, value] of Object.entries(env)) {
    const previous = process.env[name];
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
    process.env[name] = value;
  }
  const calls: { url: URL; init: RequestInit }[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    calls.push({ url: new URL(input), init });
    return response();
  });
  return calls;
}

test('trends request omits search_query and uses private GET with no credentials in URLs or results', async t => {
  const calls = setup(t, () => Response.json({
    audio: [
      { audio_id: id, title: 'Tempo', display_artist: 'Test', duration_in_ms: 100000,
        cover_artwork_thumbnail_uri: cover, download_url: preview, is_ads_eligible: false },
      { audio_id: '98', title: 'Drive', on_platform_audio_preview_link: link, is_ads_eligible: null },
      { audio_id: id }, { audio_id: 'oops' },
    ],
    paging: { next: 'https://graph.facebook.com/ig_audio?access_token=' + token },
  }));
  const tracks = await searchInstagram('  ', 'music');
  assert.equal(calls.length, 1);
  const [{ url, init }] = calls;
  assert.equal(url.origin + url.pathname, 'https://graph.facebook.com/v26.0/ig_audio');
  assert.deepEqual(Object.fromEntries(url.searchParams), { audio_type: 'music', user_id: '12345' });
  assert.equal(new Headers(init.headers).get('authorization'), 'Bearer ' + token);
  assert.equal(init.method, 'GET');
  assert.equal(init.cache, 'no-store');
  assert.equal(init.redirect, 'error');
  assert.equal(JSON.stringify(tracks).includes(token), false);
  assert.deepEqual(tracks.map(track => track.id), [id, '98']);
  assert.equal(tracks[0].adsEligible, false);
  assert.equal(tracks[0].durationMs, 100000);
  assert.equal(tracks[0].previewUrl, preview);
  assert.equal(tracks[0].cover, cover);
  assert.equal(tracks[1].openUrl, link);
  assert.equal(tracks[1].adsEligible, undefined);
});

test('original sound search encodes the query as a single parameter and shows the creator', async t => {
  const calls = setup(t, () => Response.json({ audio: [
    { audio_id: id, ig_username: 'runner', profile_picture_url: cover, download_url: null },
  ] }));
  const [track] = await searchInstagram('  vélo & swim + run  ', 'original_sound');
  assert.deepEqual(Object.fromEntries(calls[0].url.searchParams), {
    audio_type: 'original_sound', user_id: '12345', search_query: 'vélo & swim + run',
  });
  assert.equal(track.title, 'Original audio');
  assert.equal(track.artist, '@runner');
  assert.equal(track.cover, cover);
  assert.equal(track.previewUrl, undefined);
});

test('lookup validates the requested ID, refreshes the preview and rejects a different result', async t => {
  const calls = setup(t, () => Response.json({
    audio_id: id, title: 'Drive', cover_artwork_thumbnail_url: cover, download_url: preview,
  }));
  await assert.rejects(getInstagramAudio('12/media?fields=id'), { code: 'invalid' });
  assert.equal(calls.length, 0);
  const track = await getInstagramAudio(id);
  assert.equal(calls[0].url.href, 'https://graph.facebook.com/v26.0/' + id + '?user_id=12345');
  assert.equal(track.cover, cover);
  assert.equal(track.previewUrl, preview);
  await assert.rejects(getInstagramAudio('345'), { code: 'unavailable' });
});

test('no untrusted media links or credentials reach the player', async t => {
  const calls = setup(t, () => Response.json({ audio: [
    { audio_id: id, download_url: 'https://fbcdn.net.evil.example/a', cover_artwork_thumbnail_uri: 'javascript:alert(1)',
      on_platform_audio_preview_link: 'https://www.instagram.com@other.example/' },
    { audio_id: '12', download_url: preview + '&access_token=' + token,
      on_platform_audio_preview_link: 'http://www.instagram.com/' },
  ] }));
  for (const track of await searchInstagram('', 'music')) {
    assert.ok(!track.previewUrl && !track.cover && !track.openUrl);
  }
  delete process.env.INSTAGRAM_GRAPH_ACCESS_TOKEN;
  await assert.rejects(searchInstagram('', 'music'), { code: 'unconfigured' });
  assert.equal(calls.length, 1);
});

test('Graph permission, quota, malformed and transport errors expose only safe messages', async t => {
  const responses = [
    () => Response.json({ error: { code: 10, message: token } }),
    () => new Response(token, { status: 429 }),
    () => Response.json({ paging: { next: token } }),
    () => { throw new Error(token); },
  ];
  setup(t, () => responses.shift()!());
  for (const code of ['forbidden', 'rate_limit', 'unavailable', 'unavailable']) {
    await assert.rejects(searchInstagram('', 'music'), (e: unknown) =>
      e instanceof MusicError && e.code === code && !e.message.includes(token));
  }
});
