import test from 'node:test';
import assert from 'node:assert/strict';
import { waitForImportPreviews } from './uploadReelAsset';

test('polling keeps partial results, asking only for the remaining sources', async () => {
  const calls:string[][]=[];
  const progress:number[]=[];
  const result=await waitForImportPreviews(['x','x','y'],n=>progress.push(n),new AbortController().signal,
    async ids=>{
      calls.push(ids);
      const id=ids[0];
      return {media:{[id]:'preview-'+id},posters:{[id]:'still-'+id}};
    },async()=>{});
  assert.deepEqual(calls,[['x','y'],['y']]);
  assert.deepEqual(progress,[0,1]);
  assert.deepEqual(result,{media:{x:'preview-x',y:'preview-y'},posters:{x:'still-x',y:'still-y'}});
});

test('using originals interrupts the wait and keeps prepared clips', async () => {
  const skip=new AbortController();
  let requests=0;
  const result=await waitForImportPreviews(['x','y'],()=>{},skip.signal,async ()=>{
    requests++;
    return {media:{x:'ready'},posters:{}};
  },async()=>skip.abort());
  assert.equal(requests,1);
  assert.deepEqual(result.media,{x:'ready'});
});

test('an unavailable status endpoint does not reject the completed upload', async () => {
  const result=await waitForImportPreviews(['x'],()=>{},new AbortController().signal,
    async()=>{throw new Error('offline');});
  assert.deepEqual(result,{media:{},posters:{}});
});
