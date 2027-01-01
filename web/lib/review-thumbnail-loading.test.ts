import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import test from 'node:test';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { drive_v3 } from 'googleapis';
import { NextRequest } from 'next/server';
import sharp from 'sharp';
import { GET as poster } from '../app/api/content-assets/[id]/poster/route';
import { GET as thumb } from '../app/api/content-assets/[id]/thumb/route';
import { extractDriveVideoPosterJpeg } from '@fr94/drive-video-poster';
import { generateAssetImageThumb } from './asset-image-thumb-cache';
import { generateAssetVideoPoster } from './asset-video-poster-cache';
import { sizedDriveThumbnail } from './drive-thumbnail';
import { enrichReviewDriveFiles } from './enrich-review-drive-files';
import { listCandidateSourceReviewFiles } from './list-candidate-source-files';

test('Review lists existing and imported sources in order without opening Drive or modifying local thumbnail URLs', async () => {
  const rows = [
    { id:'a', drive_file_id:'one', mime_type:'video/mp4', thumbnail_path:'assets/a.jpg' },
    { id:'b', drive_file_id:'two', mime_type:'video/webm' },
    { id:'c', drive_file_id:'three', mime_type:'image/png' },
    { id:'d', drive_file_id:'four', mime_type:'audio/mp4' },
  ];
  const db = { from: () => ({ select: () => ({ in: async () => ({ data:rows }) }) }) } as unknown as SupabaseClient;
  let opened = 0;
  const files = await listCandidateSourceReviewFiles(db, async () => { opened++; throw new Error('offline'); },
    { source_asset_ids:['c','a','b','b','d'] });
  assert.equal(opened, 0);
  assert.deepEqual(files.map(f => f.sourceAssetId), ['c','a','b','d']);
  assert.deepEqual(files.map(f => sizedDriveThumbnail(f.thumbnailLink, 320)), [
    '/api/content-assets/c/thumb', '/api/content-assets/a/thumbnail', '/api/content-assets/b/poster', null,
  ]);
  assert.equal(sizedDriveThumbnail('https://cdn.invalid/image=s30', 320), 'https://cdn.invalid/image=w320');
  const folder = enrichReviewDriveFiles([{ ...files[1], thumbnailLink:null, posterUrl:null }], 'candidate');
  assert.equal(folder[0].posterUrl, '/api/content-review/drive-file/one/poster?candidateId=candidate');
});

test('stored image and video thumbnails reuse private signed objects and require authorization', async t => {
  Object.assign(process.env, { SUPABASE_URL:'https://db.invalid', SUPABASE_SERVICE_ROLE_KEY:'test' });
  const request = new NextRequest('https://studio.invalid', { headers:{cookie:'sb-db-auth-token=fixture'} });
  const calls:string[] = [];
  let kind = 'video';
  t.mock.method(globalThis, 'fetch', async (input:string) => {
    const url = new URL(input);
    calls.push(url.pathname);
    if (url.pathname === '/rest/v1/content_assets') {
      assert.match(url.searchParams.get('select')??'', /thumbnail_path/);
      return Response.json([{id:kind,media_type:kind,drive_file_id:'file',thumbnail_path:'assets/' + kind + '.jpg'}]);
    }
    if (url.pathname.startsWith('/storage/v1/object/sign/')) {
      return Response.json({signedURL:'/object/sign/private/' + kind + '.jpg?token=fixture'});
    }
    throw new Error('Unexpected request');
  });
  for (const get of [poster,thumb]) {
    const ctx = { params:Promise.resolve({id:kind}) };
    const before = calls.length;
    assert.equal((await get(new NextRequest('https://studio.invalid'),ctx)).status,401);
    assert.equal(calls.length,before);
    const value = await get(request,ctx);
    assert.equal(value.status,307);
    assert.match(value.headers.get('Cache-Control')??'',/private/);
    assert.match(value.headers.get('Location')??'', /\.jpg\?token=fixture$/);
    assert.equal(calls.length,before+2);
    kind='image';
  }
});

test('two simultaneous requests use one Drive preview, never the source video or image',async t=>{
  const jpeg = await sharp({create:{width:50,height:80,channels:3,background:'orange'}}).jpeg().toBuffer();
  let media=0, requests=0, thumbs=0;
  const drive = { files: { get: async (params:{alt?:string})=>{
    if (params.alt==='media') media++;
    requests++;
    return { data:{ thumbnailLink:'https://cdn.invalid/image=s40' } };
  } } } as unknown as drive_v3.Drive;
  t.mock.method(globalThis,'fetch',async()=>{
    thumbs++;
    return new Response(new Uint8Array(jpeg));
  });
  const imageId=randomUUID(), videoId=randomUUID();
  const images=await Promise.all([0,1].flatMap(()=>[
    generateAssetImageThumb(drive,imageId,'image'),
    generateAssetVideoPoster(drive,videoId,'video',{mimeType:'video/mp4'}),
  ]));
  assert.ok(images.every(b=>b?.length));
  assert.equal(media,0);
  assert.equal(requests,2);
  assert.equal(thumbs,2);
});

test('an upstream ignoring ranges cannot stream an entire large file into a poster request', async () => {
  let consumed=0;
  let range='';
  async function* bytes(){
    for(let i=0;i<200;i++){
      consumed++;
      yield Buffer.alloc(256*1024);
    }
  }
  const drive={ files:{get:async (_:unknown,options:{headers:{Range:string}})=>{
    range=options.headers.Range;
    return {status:200,headers:{},data:Readable.from(bytes())};
  }} } as unknown as drive_v3.Drive;
  assert.equal(await extractDriveVideoPosterJpeg(drive,'video',{mimeType:'video/mp4'}),null);
  assert.equal(range,'bytes=0-1048575');
  assert.ok(consumed<10);
});
