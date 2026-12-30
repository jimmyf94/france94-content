import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test, { type TestContext } from 'node:test';
import { NextRequest } from 'next/server';
import { loadCustomFont, MAX_FONT_BYTES } from '@fr94/reel-font-storage';
import { parseTimeline } from '@fr94/reel-timeline';
import { GET as list, POST as upload } from '../app/api/content-review/fonts/route';
import { GET as preview } from '../app/api/content-review/fonts/[id]/route';
import { getSupabaseServiceRole } from './supabase-server';
import { checkTimelineSources } from './timeline-assets';

const origin = 'https://studio.invalid';
const url = origin + '/api/content-review/fonts';
const cookie = 'sb-db-auth-token=base64-' + Buffer.from(JSON.stringify({
  access_token: 'fixture', refresh_token: 'fixture', expires_at: Math.floor(Date.now() / 1000) + 3600,
})).toString('base64url');
const request = () => new NextRequest(url, { headers: { cookie, origin } });
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const valid = readFileSync(new URL('../public/reel-fonts/poppins/700.woff', import.meta.url));

function form(name: string, bytes: Buffer = valid) {
  const body = new FormData();
  body.set('file', new Blob([new Uint8Array(bytes)]), name);
  return new NextRequest(url, { method: 'POST', headers: { cookie, origin }, body });
}

function fixture(t: TestContext) {
  Object.assign(process.env, {
    NEXT_PUBLIC_SUPABASE_URL: 'https://db.invalid', NEXT_PUBLIC_SUPABASE_ANON_KEY: 'test',
    SUPABASE_URL: 'https://db.invalid', SUPABASE_SERVICE_ROLE_KEY: 'test', ALLOWED_EMAILS: 'test@example.invalid',
  });
  const bucket = 'studio-reel-fonts';
  const files = new Map<string, Uint8Array<ArrayBuffer>>();
  const created: Record<string, unknown>[] = [];
  const calls: string[] = [];
  const state = { exists: false, public: false, race: false, apps: ['content'] };
  const video = { id: randomUUID(), drive_file_id: 'a', status: 'processed', original_filename: 'First.mp4',
    duration_seconds: '8', mime_type: 'video/mp4', candidate_eligibility: 'manual_only' };
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    const path = new URL(input).pathname;
    if (path === '/auth/v1/user') {
      return Response.json({ id: randomUUID(), email: 'test@example.invalid', app_metadata: { apps: state.apps } });
    }
    if (path === '/rest/v1/content_assets') return Response.json([video]);
    calls.push(path);
    if (path === '/storage/v1/bucket/' + bucket) return state.exists
      ? Response.json({ id: bucket, public: state.public })
      : Response.json({ statusCode: '404', message: 'Bucket not found' }, { status: 400 });
    if (path === '/storage/v1/bucket' && init.method === 'POST') {
      state.exists = true;
      created.push(JSON.parse(String(init.body)));
      return state.race ? Response.json({ message: 'Already exists' }, { status: 409 }) : Response.json({ name: bucket });
    }
    if (path === '/storage/v1/object/list/' + bucket) {
      const { offset, limit, search } = JSON.parse(String(init.body));
      const rows = [...files.keys()].filter(name => !search || name.includes(search));
      return Response.json(rows.slice(offset, offset + limit).map(name => ({ name, id: randomUUID() })));
    }
    const prefix = '/storage/v1/object/' + bucket + '/';
    if (path.startsWith(prefix)) {
      const key = path.slice(prefix.length);
      if (init.method === 'POST') {
        files.set(key, new Uint8Array(await new Response(init.body).arrayBuffer()));
        return Response.json({ Id: randomUUID(), Key: key });
      }
      if (files.has(key)) return new Response(files.get(key));
    }
    throw new Error('Unexpected storage request');
  });
  return { files, created, state, calls, video };
}

test('font routes enforce session, same-origin upload, file type and size before storage', async t => {
  const { calls, state } = fixture(t);
  assert.equal((await list(new NextRequest(url))).status, 401);
  assert.equal((await preview(new NextRequest(url),ctx('custom-' + randomUUID()))).status, 401);
  assert.equal((await upload(new NextRequest(url))).status, 401);
  state.apps = [];
  assert.equal((await list(request())).status, 403);
  assert.equal((await preview(request(),ctx('custom-' + randomUUID()))).status, 403);
  assert.equal((await upload(form('valid.woff'))).status, 403);
  state.apps = ['content'];
  const other = form('valid.woff');
  other.headers.set('origin', 'https://other.invalid');
  assert.equal((await upload(other)).status, 403);
  assert.equal((await upload(form('font.svg'))).status, 400);
  assert.equal((await upload(form('font.ttf', Buffer.from('not a font')))).status, 422);
  assert.equal((await upload(form('font.woff', Buffer.alloc(MAX_FONT_BYTES + 1)))).status, 413);
  assert.equal((await preview(request(),ctx('custom-../private'))).status, 400);
  assert.deepEqual(calls, []);
});

test('an uploaded face reopens by ID with identical bytes in the preview and worker', async t => {
  const { files, created, video } = fixture(t);
  assert.deepEqual(await (await list(request())).json(), { fonts: [] });
  assert.equal(created.length, 0);
  const saved = await upload(form('Dénia_Bold.woff'));
  assert.equal(saved.status, 201);
  const { font } = await saved.json();
  assert.deepEqual(created, [{ id: 'studio-reel-fonts', name: 'studio-reel-fonts', public: false,
    file_size_limit: MAX_FONT_BYTES, allowed_mime_types: ['font/ttf', 'font/otf', 'font/woff'] }]);
  assert.equal(font.name, 'Dénia Bold');
  assert.match(font.id, /^custom-[0-9a-f-]{36}$/);
  assert.deepEqual(await (await list(request())).json(), { fonts: [font] });
  const bytes = await preview(request(),ctx(font.id));
  assert.equal(bytes.status, 200);
  assert.equal(bytes.headers.get('content-type'), 'font/woff');
  assert.equal(bytes.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(Buffer.from(await bytes.arrayBuffer()), valid);
  const db = getSupabaseServiceRole();
  assert.deepEqual(await loadCustomFont(db,font.id), valid);
  const cue = { id:'brand', kind:'text', text:'Étape 1', start:0, end:100,
    y:960, size:80, font:font.id, color:'#ffffff' };
  const timeline = parseTimeline({ version:1, clips:[{ id:'clip', kind:'video', assetId:video.id,
    name:'Intro', sourceFrames:240, volume:0, inFrame:0, outFrame:240, overlays:[cue] }],
    audio:[], layers:[{ ...cue, id:'end', start:120, end:240 }] });
  await checkTimelineSources(db,timeline);
  files.clear();
  assert.equal((await preview(request(),ctx(font.id))).status, 404);
  await assert.rejects(checkTimelineSources(db,timeline), /uploaded font is missing/);
});

test('simultaneous initial uploads handle a private bucket race and refuse public storage', async t => {
  const { state, files } = fixture(t);
  state.race = true;
  assert.equal((await upload(form('Logo.woff'))).status, 201);
  state.public = true;
  assert.equal((await list(request())).status, 503);
  assert.equal((await upload(form('Subtitle.woff'))).status, 503);
  assert.equal(files.size, 1);
});

test('duplicate filenames keep independent stable IDs and the library spans storage pages', async t => {
  const { files, created } = fixture(t);
  const first = (await (await upload(form('Logo.woff'))).json()).font;
  const second = (await (await upload(form('Logo.woff'))).json()).font;
  assert.notEqual(first.id, second.id);
  assert.equal(created.length, 1);
  const key = Buffer.from('Logo').toString('base64url');
  for (let i = 0; i < 100; ++i) files.set('custom-' + randomUUID() + '.' + key, new Uint8Array(1));
  files.set('other.bin', new Uint8Array(1));
  const { fonts } = await (await list(request())).json();
  assert.equal(fonts.length, 102);
  assert.ok(fonts.every((f: {name: string}) => f.name === 'Logo'));
  assert.deepEqual(await loadCustomFont(getSupabaseServiceRole(),first.id), valid);
});
