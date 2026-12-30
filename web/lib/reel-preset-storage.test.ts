import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { NextRequest } from 'next/server';
import { DELETE, GET, POST } from '../app/api/content-review/presets/route';
import { MAX_PRESET_BYTES } from './reel-preset-storage';

const origin = 'https://studio.invalid';
const url = origin + '/api/content-review/presets';
const cookie = 'sb-db-auth-token=base64-' + Buffer.from(JSON.stringify({
  access_token: 'fixture', refresh_token: 'fixture', expires_at: Math.floor(Date.now() / 1000) + 3600,
})).toString('base64url');
function request(method = 'GET', body?: string, id = '') {
  return new NextRequest(url + '?id=' + encodeURIComponent(id), {
    method, headers: { cookie, origin, 'content-type': 'application/json' }, body,
  });
}
const save = (draft: unknown) => POST(request('POST', JSON.stringify(draft)));
const remove = (id: string) => DELETE(request('DELETE', undefined, id));
const text = { id: 'my-caption', kind: 'text', text: 'Départ à Dénia', start: 60, end: 100,
  y: 1200, size: 88, font: 'poppins', weight: 700, color: '#ffffff', boxWidth: 700, outline: '#070707' };
const style = { name: '  Titre • 94  ', kind: 'style', layers: [text] };
const graphic = { ...text, kind: 'graphic', id: 'logo', text: '', assetId: randomUUID(), start: 45 };
const component = { name: 'Étape', kind: 'component', layers: [graphic, text] };

function fixture(t: TestContext) {
  Object.assign(process.env, {
    NEXT_PUBLIC_SUPABASE_URL: 'https://db.invalid', NEXT_PUBLIC_SUPABASE_ANON_KEY: 'test',
    SUPABASE_URL: 'https://db.invalid', SUPABASE_SERVICE_ROLE_KEY: 'test', ALLOWED_EMAILS: 'test@example.invalid',
  });
  const bucket = 'studio-reel-presets';
  const files = new Map<string, string>();
  const created: unknown[] = [];
  const calls: string[] = [];
  const state = { exists: false, public: false, race: false, apps: ['content'], downloads: 0 };
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    const target = new URL(input);
    const path = target.pathname;
    if (path === '/auth/v1/user') {
      return Response.json({ id: randomUUID(), email: 'test@example.invalid', app_metadata: { apps: state.apps } });
    }
    calls.push(path);
    if (path === '/rest/v1/content_assets') {
      return Response.json(target.searchParams.get('id')?.includes(graphic.assetId)
        ? [{ id: graphic.assetId, drive_file_id: 'private', status: 'processed', mime_type: 'image/png' }] : []);
    }
    if (path === '/storage/v1/bucket/' + bucket && state.exists) {
      return Response.json({ id: bucket, public: state.public });
    }
    if (path.startsWith('/storage/v1/bucket/')) {
      return Response.json({ statusCode: '404', message: 'Bucket not found' }, { status: 400 });
    }
    if (path === '/storage/v1/bucket' && init.method === 'POST') {
      state.exists = true;
      created.push(JSON.parse(String(init.body)));
      return state.race ? Response.json({ message: 'Already exists' }, { status: 409 }) : Response.json({ name: bucket });
    }
    if (path === '/storage/v1/object/list/' + bucket) {
      const { offset, limit } = JSON.parse(String(init.body));
      return Response.json([...files.keys()].slice(offset, offset + limit).map(name => ({ name, id: name })));
    }
    const prefix = '/storage/v1/object/' + bucket;
    if (path === prefix && init.method === 'DELETE') {
      for (const key of JSON.parse(String(init.body)).prefixes) files.delete(key);
      return Response.json([]);
    }
    if (path.startsWith(prefix + '/')) {
      const key = path.slice(prefix.length + 1);
      if (init.method === 'POST') {
        assert.equal(new Headers(init.headers).get('content-type'), 'application/json');
        assert.equal(new Headers(init.headers).get('x-upsert'), 'false');
        files.set(key, await new Response(init.body).text());
        return Response.json({ Id: randomUUID(), Key: key });
      }
      state.downloads++;
      return new Response(files.get(key));
    }
    throw new Error('Unexpected request ' + path);
  });
  return { files, created, state, calls };
}

test('preset routes require Studio access and same-origin writes, reject malformed or oversized input', async t => {
  const { calls, state } = fixture(t);
  for (const route of [GET, POST, DELETE]) {
    assert.equal((await route(new NextRequest(url))).status, 401);
    state.apps = [];
    assert.equal((await route(request())).status, 403);
  }
  state.apps = ['content'];
  for (const route of [POST, DELETE]) {
    const other = request('POST', JSON.stringify(style), randomUUID());
    other.headers.set('origin', 'https://foreign.invalid');
    assert.equal((await route(other)).status, 403);
  }
  assert.equal((await POST(request('POST', '{'))).status, 400);
  assert.equal((await POST(request('POST', ' '.repeat(MAX_PRESET_BYTES + 1)))).status, 413);
  assert.equal((await save({ ...style, id: randomUUID() })).status, 422);
  assert.equal((await save({ ...component, layers: [] })).status, 422);
  assert.equal((await remove('../x.json')).status, 400);
  assert.deepEqual(calls, []);
});

test('styles discard original words, use private UUID paths, and load across sessions without stale deletions', async t => {
  const { state, files, created } = fixture(t);
  assert.deepEqual(await (await GET(request())).json(), { presets: [] });
  assert.equal((await remove(randomUUID())).status, 200);
  assert.equal(created.length, 0);
  state.race = true;
  const saved = await save(style);
  assert.equal(saved.status, 201);
  const { preset } = await saved.json();
  assert.equal(preset.name, 'Titre • 94');
  assert.equal(new Date(preset.createdAt).toISOString(), preset.createdAt);
  assert.deepEqual(created, [{ id: 'studio-reel-presets', name: 'studio-reel-presets', public: false,
    file_size_limit: MAX_PRESET_BYTES, allowed_mime_types: ['application/json'] }]);
  assert.deepEqual([...files.keys()], [preset.id + '.json']);
  const raw = files.get(preset.id + '.json')!;
  assert.ok(!raw.includes(text.text) && !raw.includes(text.id));
  assert.deepEqual(JSON.parse(raw), preset);
  assert.deepEqual(preset.layers, [{ ...text, id: 'layer-1', text: 'New title', start: 0, end: 90 }]);
  for (let i = 0; i < 2; i++) {
    const listed = await GET(request());
    assert.equal(listed.headers.get('cache-control'), 'private, no-store');
    assert.deepEqual(await listed.json(), { presets: [preset] });
  }
  assert.equal(state.downloads, 1);
  files.clear();
  assert.deepEqual(await (await GET(request())).json(), { presets: [] });
});

test('independent component copies preserve layer offsets, reject missing private sources and delete by ID only', async t => {
  const { files, state } = fixture(t);
  assert.equal((await save({ ...style, layers: [{ ...text, font: 'custom-' + randomUUID() }] })).status, 422);
  assert.equal((await save({ ...component, layers: [{ ...graphic, assetId: randomUUID() }] })).status, 422);
  assert.equal(state.exists, false);
  const [a, b] = await Promise.all([save(component), save(component)]);
  const first = (await a.json()).preset;
  const second = (await b.json()).preset;
  assert.notEqual(first.id, second.id);
  assert.deepEqual(first.layers, [{ ...graphic, id: 'layer-1', start: 0, end: 55 },
    { ...text, id: 'layer-2', start: 15, end: 55 }]);
  assert.equal(files.size, 2);
  assert.deepEqual(await (await remove(first.id)).json(), { ok: true });
  assert.deepEqual(await (await GET(request())).json(), { presets: [second] });
  state.public = true;
  assert.equal((await GET(request())).status, 503);
  assert.equal((await save(style)).status, 503);
  assert.equal((await remove(second.id)).status, 503);
  assert.equal(files.size, 1);
});

test('pagination skips unrelated and invalid objects and preserves newest-first order', async t => {
  const { files, state } = fixture(t);
  state.exists = true;
  files.set('other.json', '{}');
  files.set(randomUUID() + '.json', '{');
  for (let i = 0; i <= 100; i++) {
    const id = randomUUID();
    files.set(id + '.json', JSON.stringify({ ...style, id, name: String(i), createdAt: new Date(i).toISOString() }));
  }
  const { presets } = await (await GET(request())).json();
  assert.equal(presets.length, 101);
  assert.equal(presets[0].name, '100');
  assert.equal(presets[100].name, '0');
  assert.equal(state.downloads, 102);
});
