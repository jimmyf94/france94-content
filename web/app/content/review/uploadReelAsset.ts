import type { TimelineSource } from '@fr94/reel-timeline';
import type { PlaybackAssets } from '@/lib/timeline-playback';
import {
  reelImportFormat, REEL_IMPORT_CHUNK, REEL_IMPORT_MAX_BYTES, REEL_IMPORT_MAX_FRAMES,
  type ImportProgress, type ImportMetadata,
} from '@/lib/reel-import-formats';

export { REEL_IMPORT_ACCEPT, REEL_IMPORT_MAX_BYTES } from '@/lib/reel-import-formats';

type Uploaded = TimelineSource & { mimeType: string };
type Result = ImportProgress | { item: Uploaded };
const endpoint = '/api/content-review/imports';

export async function getImportPreviews(ids:string[],signal:AbortSignal):Promise<PlaybackAssets> {
  const result:PlaybackAssets={media:{},posters:{}};
  const keys=[...new Set(ids)];
  for(let i=0;i<keys.length;i+=40){
    const batch=keys.slice(i,i+40);
    const response=await fetch(endpoint+'?ids='+batch.map(encodeURIComponent).join(','),{
      cache:'no-store',credentials:'same-origin',signal:AbortSignal.any([signal,AbortSignal.timeout(6000)]),
    });
    if(!response.ok)throw new Error('Preview check unavailable');
    const data:PlaybackAssets=await response.json();
    for(const id of batch){
      if(data.media[id])result.media[id]=data.media[id];
      if(data.posters[id])result.posters[id]=data.posters[id];
    }
  }
  return result;
}

function delay(ms:number,signal:AbortSignal){
  return new Promise<void>(resolve=>{
    const timer=setTimeout(done,ms);
    function done(){
      clearTimeout(timer);
      signal.removeEventListener('abort',done);
      resolve();
    }
    signal.addEventListener('abort',done,{once:true});
  });
}

// Registration is already complete. On cancellation, timeout or provider
// failure, keep any prepared clips and let the editor pick up the rest.
export async function waitForImportPreviews(ids:string[],report:(ready:number,total:number)=>void,
  signal:AbortSignal, lookup=getImportPreviews, pause=delay):Promise<PlaybackAssets>{
  const ready:PlaybackAssets={media:{},posters:{}};
  const pending=new Set(ids);
  const total=pending.size;
  const until=AbortSignal.any([signal,AbortSignal.timeout(90_000)]);
  for(let attempt=0;pending.size && !until.aborted;attempt++){
    report(total-pending.size,total);
    if(attempt)await pause(Math.min(attempt*1500,8000),until);
    if(until.aborted)break;
    try {
      const batch=await lookup([...pending],until);
      Object.assign(ready.media,batch.media);
      Object.assign(ready.posters,batch.posters);
      for(const id of pending)if(ready.media[id])pending.delete(id);
    } catch { break; }
  }
  return ready;
}

async function measure(file: File, signal: AbortSignal): Promise<ImportMetadata> {
  const { name, size } = file;
  const { kind, mimeType } = reelImportFormat(name);
  if (!size || size > REEL_IMPORT_MAX_BYTES) throw new Error('Choose a non-empty file up to 300 MiB.');
  const url = URL.createObjectURL(file.slice(0, size, mimeType));
  const el = kind === 'image' ? new Image() : document.createElement(kind);
  try {
    const frames = await new Promise<number | null>((resolve, reject) => {
      const controller = new AbortController();
      const options = { signal: controller.signal };
      const timer = window.setTimeout(() => fail('Media took too long to open. Try a different export.'), 30000);
      function finish(frames: number | null, error?: Error) {
        controller.abort();
        window.clearTimeout(timer);
        if (error) reject(error);
        else resolve(frames);
      }
      function fail(text: string) { finish(null, new Error(text)); }
      signal.addEventListener('abort', () => finish(null, signal.reason), options);
      el.addEventListener('error', () => fail('This browser cannot preview the file. Check its format and codec.'), options);
      if (el instanceof HTMLImageElement) {
        el.addEventListener('load', () => {
          if (!el.naturalWidth || !el.naturalHeight) return fail('Could not read the image.');
          finish(null);
        }, options);
      } else {
        el.muted = true;
        el.preload = 'auto';
        const ready = () => {
          const frames = Math.round(el.duration * 30);
          if (!Number.isSafeInteger(frames) || frames < 1 || frames > REEL_IMPORT_MAX_FRAMES) {
            return fail('Choose media with a readable duration from one frame to four hours.');
          }
          finish(frames);
        };
        el.addEventListener('loadeddata', () => {
          if (el instanceof HTMLVideoElement && (!el.videoWidth || !el.videoHeight)) return fail('The file has no video track.');
          if (Number.isFinite(el.duration)) return ready();
          // MediaRecorder WebM may have no duration element. Seeking beyond
          // the end of a local blob makes the browser scan its timestamps.
          el.addEventListener('durationchange', () => { if (Number.isFinite(el.duration)) ready(); }, options);
          el.addEventListener('seeked', ready, options);
          el.currentTime = 1e9;
        }, { ...options, once: true });
      }
      el.src = url;
    });
    return { name, size, frames };
  } finally {
    el.removeAttribute('src');
    if (el instanceof HTMLMediaElement) el.load();
    URL.revokeObjectURL(url);
  }
}

async function request(init: RequestInit, signal: AbortSignal) {
  const response = await fetch(endpoint, { ...init, credentials: 'same-origin', cache: 'no-store',
    signal: AbortSignal.any([signal, AbortSignal.timeout(60000)]) });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result) {
    const error = new Error(result?.error || 'Studio could not import this file.');
    if (response.status < 500 && response.status !== 429) throw new Rejected(error.message);
    throw error;
  }
  return result as Result;
}
class Rejected extends Error {}

export async function uploadReelAsset(file: File, onProgress: (fraction: number) => void,
  signal: AbortSignal): Promise<Uploaded> {
  signal.throwIfAborted();
  onProgress(0);
  const meta = await measure(file, signal);
  let result = await request({ method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(meta) }, signal);
  let retries = 0, probe = false;
  while (!('item' in result)) {
    const { ticket, offset } = result;
    if (!ticket || !Number.isSafeInteger(offset) || offset < 0 || offset >= file.size) {
      throw new Error('Invalid upload progress. Restart the import.');
    }
    const end = Math.min(file.size, offset + REEL_IMPORT_CHUNK);
    onProgress(offset / file.size);
    try {
      const next = await request({
        method: 'PUT',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Studio-Import': ticket,
          'Content-Range': 'bytes ' + (probe ? '*' : offset + '-' + (end - 1)) + '/' + file.size,
        },
        body: probe ? null : file.slice(offset, end),
      }, signal);
      if ('item' in next || next.offset > offset) retries = 0;
      else if (!probe) throw new Error('The upload is stalled. Check your connection.');
      result = next;
      probe = false;
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof Rejected || ++retries > 3) throw error;
      // A lost response could be a successful write. Ask for the committed
      // offset before sending more bytes, including after the final chunk.
      probe = true;
      await new Promise<void>(resolve => window.setTimeout(resolve, 400 * 2 ** (retries - 1)));
    }
  }
  onProgress(1);
  return result.item;
}
