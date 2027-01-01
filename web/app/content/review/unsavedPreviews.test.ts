import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { newReelTimeline } from '@/lib/new-reel';
import { insertMedia } from '@/lib/reel-insert';
import { mergePreviews, unsavedPreviewKey } from './unsavedPreviews';

const source = () => ({kind:'video' as const,assetId:randomUUID(),name:'Source',sourceFrames:90});

test('only unsaved, unprepared videos and video layers need an import refresh',()=>{
  const saved = newReelTimeline([source()]);
  const shot=source(),layer=source();
  const {timeline}=insertMedia(saved,[
    {role:'shot',source:shot},{role:'shot',source:{...source(),kind:'image'}},
    {role:'video',source:layer},{role:'shot',source:shot},
  ],0,0);
  assert.equal(unsavedPreviewKey(saved,saved),'');
  assert.equal(unsavedPreviewKey(timeline,saved),[shot.assetId,layer.assetId].sort().join(','));
  const ready={media:{[shot.assetId]:'signed-mp4'},posters:{[shot.assetId]:'signed-poster'}};
  assert.equal(unsavedPreviewKey(timeline,saved,ready),layer.assetId);
  const merged=mergePreviews({...ready,base:{key:'old',url:'sequence'}},{media:{[layer.assetId]:'signed-webm'},posters:{}});
  assert.equal(unsavedPreviewKey(timeline,saved,merged),'');
  assert.equal(merged.base?.url,'sequence');
  assert.equal(merged.posters[shot.assetId],'signed-poster');
  assert.equal(merged.media[shot.assetId],'signed-mp4');
  assert.ok(!JSON.stringify(timeline).includes('signed-'));
});
