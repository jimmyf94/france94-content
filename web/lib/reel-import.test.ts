import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { google } from 'googleapis';
import { NextRequest } from 'next/server';
import { GET, POST, PUT } from '../app/api/content-review/imports/route';
import { getImportPreviews, uploadReelAsset } from '../app/content/review/uploadReelAsset';
import { REEL_IMPORT_CHUNK as chunk, REEL_IMPORT_MAX_BYTES as max, type ImportProgress } from './reel-import-formats';
import { continueImport, validMediaHeader } from './reel-import';

const origin = 'https://studio.invalid';
const path = '/api/content-review/imports';
const url = origin + path;
const cookie = 'sb-db-auth-token=base64-' + Buffer.from(JSON.stringify({
  access_token: 'fixture', refresh_token: 'fixture', expires_at: Math.floor(Date.now() / 1000) + 86400,
})).toString('base64url');

function request(body: BodyInit, headers: Record<string, string> = {}) {
  const method = typeof body === 'string' ? 'POST' : 'PUT';
  return new NextRequest(url, { method, body, headers: {
    origin, cookie, 'content-type': method === 'POST' ? 'application/json' : 'application/octet-stream', ...headers,
  } });
}
const start = (data: unknown) => POST(request(JSON.stringify(data)));
const put = (p: ImportProgress, bytes: Uint8Array, size: number) => PUT(request(new Uint8Array(bytes), {
  'x-studio-import': p.ticket,
  'content-range': 'bytes ' + (bytes.length ? p.offset + '-' + (p.offset + bytes.length - 1) : '*') + '/' + size,
}));
const file = { name: 'Épreuve 01.webm', frames: 143, size: chunk + 25 };
const source = Buffer.concat([Buffer.from('1a45dfa3', 'hex'), Buffer.from('........webm'), Buffer.alloc(file.size - 16)]);

function fixture(t: TestContext) {
  Object.assign(process.env, {
    NEXT_PUBLIC_SUPABASE_URL: 'https://db.invalid', NEXT_PUBLIC_SUPABASE_ANON_KEY: 'test',
    SUPABASE_URL: 'https://db.invalid', SUPABASE_SERVICE_ROLE_KEY: 'test', ALLOWED_EMAILS: 'test@example.invalid',
    GOOGLE_OAUTH_CLIENT_SECRETS_JSON: JSON.stringify({web:{client_id:'test',client_secret:'unused'}}),
    GOOGLE_DRIVE_PROCESSED_RAW_FOLDER_ID: 'test-folder',
  });
  const state = { actor: randomUUID(), apps: ['content'], offset: 0, size: 0, metadata: {} as Record<string, unknown>,
    row: null as null | Record<string, unknown>, calls: 0, puts: 0, half: false, foreign: false, mismatch: false };
  t.mock.method(google.auth.OAuth2.prototype, 'getAccessToken', async () => ({ token: 'fixture-credential' }));
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    const target = new URL(input);
    if (target.pathname === '/auth/v1/user') {
      return Response.json({ id: state.actor, email: 'test@example.invalid', app_metadata: { apps: state.apps } });
    }
    state.calls++;
    const headers = new Headers(init.headers);
    if (target.pathname === '/rest/v1/content_assets') {
      if (init.method === 'POST') {
        if (state.row) return Response.json({ code:'23505',message:'duplicate' }, {status:409});
        state.row = JSON.parse(String(init.body));
        return Response.json(state.row);
      }
      return Response.json([state.row]);
    }
    assert.equal(target.origin, 'https://www.googleapis.com');
    if (target.pathname === '/drive/v3/files/drive-media') {
      assert.equal(headers.get('authorization'), 'Bearer fixture-credential');
      assert.ok(target.searchParams.get('fields')?.includes('appProperties'));
      return Response.json({ ...state.metadata, id:'drive-media', size:String(state.size) });
    }
    assert.equal(target.pathname, '/upload/drive/v3/files');
    if (init.method === 'POST') {
      assert.equal(headers.get('authorization'), 'Bearer fixture-credential');
      assert.equal(target.searchParams.get('uploadType'), 'resumable');
      state.size = Number(headers.get('x-upload-content-length'));
      state.metadata = JSON.parse(String(init.body));
      assert.deepEqual(state.metadata.parents, ['test-folder']);
      assert.equal(state.metadata.mimeType, headers.get('x-upload-content-type'));
      return new Response(null, { headers:{ Location:(state.foreign?'https://untrusted.invalid':target.origin)+
        target.pathname+'?uploadType=resumable&upload_id=test-session' } });
    }
    state.puts++;
    assert.equal(init.method, 'PUT');
    assert.equal(init.redirect, 'manual');
    assert.equal(target.searchParams.get('upload_id'), 'test-session');
    const data = Buffer.from(await new Response(init.body).arrayBuffer());
    if (data.length) {
      assert.equal(headers.get('content-range'), 'bytes '+state.offset+'-'+(state.offset+data.length-1)+'/'+state.size);
      assert.equal(headers.get('content-type'), 'video/webm');
      assert.deepEqual(data,source.subarray(state.offset,state.offset+data.length));
      state.offset += state.half ? 256*1024 : data.length;
      state.half = false;
    } else assert.equal(headers.get('content-range'), 'bytes */'+state.size);
    if (state.offset < state.size) return new Response(null, {status:308,
      headers:state.offset?{ Range:'bytes=0-'+(state.offset-1) }:{}});
    if (!data.length && !state.mismatch) return Response.json({id:'drive-media'});
    return Response.json({ ...state.metadata, id:'drive-media', size:String(state.size), md5Checksum:'storage-checksum',
      ...(state.mismatch?{parents:['other-folder']}:{}) });
  });
  return state;
}

test('direct imports require an active Studio identity and same origin and reject unsafe metadata', async t => {
  const state = fixture(t);
  for (const route of [POST,PUT]) {
    assert.equal((await route(new NextRequest(url))).status,401);
    state.apps = [];
    assert.equal((await route(request('{}'))).status,403);
    state.apps = ['content'];
    assert.equal((await route(request('{}',{origin:'https://other.invalid'}))).status,403);
  }
  for(const change of [{name:'test.svg'}, {name:'file.html'}, {name:'../run.mp4'}, {frames:null},
    {name:'test.png'}, {size:max+1}, {location:'https://other.invalid'}, {frames:0}]) {
    assert.equal((await start({...file,...change})).status,422);
  }
  assert.equal((await PUT(request(new Uint8Array(chunk+1)))).status,413);
  assert.equal(state.calls,0);
  state.foreign = true;
  assert.equal((await start(file)).status,502);
});

test('tickets protect upload address, original metadata, owner, expiry and byte range', async t => {
  const state = fixture(t);
  const started = await start(file);
  assert.equal(started.status,201);
  const token: ImportProgress = await started.json();
  const opaque = Buffer.from(token.ticket, 'base64url').toString();
  for(const marker of ['test-session','test-folder','fixture-credential',file.name])assert.ok(!opaque.includes(marker));
  const part = source.subarray(0,chunk);
  const bad = { ...token, ticket:(token.ticket[0]==='z'?'a':'z')+token.ticket.slice(1) };
  assert.equal((await put(bad,part,file.size)).status,409);
  assert.equal((await put({...token,offset:1},part,file.size)).status,409);
  assert.equal((await put(token,part,file.size+1)).status,409);
  assert.equal((await put(token,part.subarray(1),file.size)).status,409);
  assert.equal((await put(token,Buffer.alloc(chunk),file.size)).status,422);
  const actor = state.actor;
  state.actor = randomUUID();
  assert.equal((await put(token,part,file.size)).status,409);
  state.actor = actor;
  const now = Date.now();
  t.mock.method(Date,'now',()=>now + 3900_000);
  assert.equal((await put(token,part,file.size)).status,409);
  assert.equal(state.puts,0);
});

test('resume at actual Drive offset and retry a lost final response without duplicate registration', async t => {
  const state = fixture(t);
  state.half = true;
  const first: ImportProgress = await (await start(file)).json();
  const halfway: ImportProgress = await (await put(first,source.subarray(0,chunk),file.size)).json();
  assert.equal(halfway.offset,256*1024);
  const probe: ImportProgress = await (await put(first,new Uint8Array(),file.size)).json();
  assert.equal(probe.offset,halfway.offset);
  const last = await put(probe,source.subarray(probe.offset),file.size);
  assert.equal(last.status,201);
  const saved = await last.json();
  const {item} = saved;
  assert.deepEqual(Object.keys(saved), ['item']);
  assert.ok(!JSON.stringify(saved).includes('drive-media'));
  assert.equal(item.sourceFrames,file.frames);
  assert.equal(item.name,file.name);
  assert.equal(item.mimeType,'video/webm');
  assert.equal(item.kind,'video');
  assert.equal(state.row?.candidate_eligibility,'manual_only');
  assert.equal(state.row?.status,'processed');
  assert.equal(state.row?.drive_file_id,'drive-media');
  assert.equal(state.row?.id,item.assetId);
  assert.deepEqual(await (await put(probe,new Uint8Array(),file.size)).json(),{item});
  state.mismatch = true;
  assert.equal((await put(probe,new Uint8Array(),file.size)).status,502);
});

test('only the initial completed registration yields a server-side preview source', async t => {
  const state = fixture(t);
  const first: ImportProgress = await (await start(file)).json();
  const part = await continueImport(state.actor, first.ticket, 'bytes 0-'+(chunk-1)+'/'+file.size, source.subarray(0,chunk));
  assert.ok('ticket' in part && !('previewSource' in part));
  assert.equal(state.row, null);
  const final = await continueImport(state.actor, part.ticket,
    'bytes '+chunk+'-'+(file.size-1)+'/'+file.size, source.subarray(chunk));
  assert.ok('item' in final && final.previewSource);
  assert.equal(final.previewSource.id, final.item.assetId);
  assert.equal(final.previewSource.checksum, 'storage-checksum');
  assert.equal(final.previewSource.drive_file_id, 'drive-media');
  assert.equal(final.previewSource.file_size, file.size);
  assert.equal(final.previewSource.duration_seconds, file.frames/30);
  assert.equal(final.previewSource.mime_type, 'video/webm');
  const retry = await continueImport(state.actor, part.ticket, 'bytes */'+file.size, Buffer.alloc(0));
  assert.deepEqual(retry, { item: final.item, previewSource: null });
});

test('import preview reads require Studio access and accept only bounded asset IDs', async t => {
  const state = fixture(t);
  assert.equal((await GET(new NextRequest(url))).status, 401);
  const read = (ids: string) => GET(new NextRequest(url+'?ids='+encodeURIComponent(ids), { headers: { cookie } }));
  state.apps = [];
  assert.equal((await read(randomUUID())).status, 403);
  state.apps = ['content'];
  for (const invalid of ['', 'reel-preview/v1/video.mp4', Array.from({length:41},()=>randomUUID()).join(',')]) {
    assert.equal((await read(invalid)).status, 400);
  }
  assert.equal(state.calls, 0);
});

test('unsaved import preview checks deduplicate, batch and ignore unrequested objects', async t => {
  const ids = Array.from({length:41},()=>randomUUID());
  const calls: string[][] = [];
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    const target = new URL(input,origin);
    assert.equal(target.pathname, path);
    assert.equal(init.cache,'no-store');
    const requested = target.searchParams.get('ids')!.split(',');
    calls.push(requested);
    return Response.json({
      media: { [requested[0]]: 'video', other: 'ignore' },
      posters: { [requested[0]]: 'poster', other: 'ignore' },
    });
  });
  const result = await getImportPreviews([...ids,ids[0]], new AbortController().signal);
  assert.deepEqual(calls, [ids.slice(0,40),ids.slice(40)]);
  assert.deepEqual(result, {
    media: { [ids[0]]:'video', [ids[40]]:'video' },
    posters: { [ids[0]]:'poster', [ids[40]]:'poster' },
  });
});

test('format checks reject mislabeled executable and text content and distinguish AVIF from video', () => {
  const fake = Buffer.from('<script>alert("wrong")</script>');
  for(const ext of ['webm','mov','png','jpg','avif','mp4','wav','webp','mp3','m4a']) assert.equal(validMediaHeader(fake,ext),false);
  const data = Buffer.from('\x00\x00\x00\x14ftypavif....mif1','latin1');
  assert.ok(validMediaHeader(data,'avif'));
  assert.ok(!validMediaHeader(data,'mp4'));
  const mp4 = Buffer.from('\x00\x00\x00\x14ftypisom....mp42','latin1');
  assert.ok(validMediaHeader(mp4,'mp4'));
  assert.ok(!validMediaHeader(mp4,'avif'));
  assert.ok(validMediaHeader(Buffer.from('RIFF....WAVE'),'wav'));
  assert.ok(validMediaHeader(source,'webm'));
});

test('browser upload measures a WebM without declared duration and retries a lost chunk response', async t => {
  class Video extends EventTarget {
    videoWidth=1080; videoHeight=1920; duration=Infinity;
    set src(_:string) { queueMicrotask(()=>this.dispatchEvent(new Event('loadeddata'))); }
    set currentTime(_:number) { this.duration=4; this.dispatchEvent(new Event('durationchange')); }
    load() {}
    removeAttribute() {}
  }
  const bindings = { window:globalThis, document:{ createElement:()=>new Video() }, HTMLImageElement:class {},
    HTMLMediaElement:Video, HTMLVideoElement:Video };
  for (const [key,value] of Object.entries(bindings)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis,key);
    Object.defineProperty(globalThis,key,{configurable:true,value});
    t.after(()=>previous ? Object.defineProperty(globalThis,key,previous) : Reflect.deleteProperty(globalThis,key));
  }
  let n = 0;
  t.mock.method(globalThis,'fetch',async (target:string, init:RequestInit)=>{
    assert.equal(target,path);
    if (n++===0) {
      assert.equal(JSON.parse(String(init.body)).frames,120);
      return Response.json({ticket:'first',offset:0});
    }
    const range = new Headers(init.headers).get('content-range');
    if(n===2)throw new TypeError('network');
    if(n===3){
      assert.equal(range,'bytes */'+file.size);
      return Response.json({ticket:'second',offset:chunk});
    }
    assert.equal(range,'bytes '+chunk+'-'+(file.size-1)+'/'+file.size);
    return Response.json({item:{assetId:'ready',name:file.name,kind:'video',mimeType:'video/webm',sourceFrames:120}});
  });
  const progress:number[] = [];
  const item = await uploadReelAsset(new File([source],file.name),value=>progress.push(value),new AbortController().signal);
  assert.equal(item.assetId,'ready');
  assert.deepEqual(progress,[0,0,0,chunk/file.size,1]);
});
