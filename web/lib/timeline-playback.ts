import type { SupabaseClient } from '@supabase/supabase-js';
import { after } from 'next/server';
import { matchesTimelineRevision, TIMELINE_RENDER_STRATEGY } from '@fr94/publishing/reel-publish';
import { PREVIEW_BUCKET, previewObjectPath, basePreviewPath } from '@fr94/reel-preview-path';
import { baseSequenceKey, timelineAssetIds, type ReelTimeline } from '@fr94/reel-timeline';
import { dispatchGithubWorkflow, isGithubDispatchConfigured } from './github-dispatch';
import { assetThumbnailBucketName } from './asset-thumbnail-storage';
import { getSupabaseServiceRole } from './supabase-server';

export type PlaybackRow = {id:string; drive_file_id:string; checksum:string|null; mime_type:string; thumbnail_path:string|null};
export type PlaybackAssets = { media:Record<string,string>; posters:Record<string,string>; base?:{url:string;key:string} };
const empty = ():PlaybackAssets=>({media:{},posters:{}});

export function playbackAssets(db:SupabaseClient,timeline:ReelTimeline){
  return playbackForIds(db,timelineAssetIds(timeline),timeline);
}

async function playbackRows(db:SupabaseClient, ids:string[]){
  const rows:PlaybackRow[]=[];
  const unique=[...new Set(ids)];
  for(let i=0;i<unique.length;i+=60){
    const batch=unique.slice(i,i+60);
    const {data}=await db.from('content_assets').select('id,drive_file_id,checksum,mime_type,thumbnail_path')
      .in('id',batch).eq('status','processed').not('drive_file_id','is',null)
      .or('hard_locked.is.null,hard_locked.eq.false')
      .or('candidate_eligibility.is.null,candidate_eligibility.in.(eligible,manual_only)')
      .or('usage_status.is.null,usage_status.not.in.(archived,hard_locked)');
    for(const row of (data??[]) as PlaybackRow[])if(batch.includes(row.id))rows.push(row);
  }
  return rows;
}

export async function playbackForIds(db:SupabaseClient, ids:string[], timeline?:ReelTimeline):Promise<PlaybackAssets>{
  return playbackForRows(db,await playbackRows(db,ids),timeline);
}

// Only pass authorized database rows here. Search already has these rows, so
// the picker needs no second query and no per-asset round trips to Drive.
export async function playbackForRows(db:SupabaseClient,rows:PlaybackRow[],timeline?:ReelTimeline):Promise<PlaybackAssets>{
  const out=empty();
  const mediaPaths:Record<string,string>={};
  const buckets=new Map<string,Map<string,{id:string;kind:keyof PlaybackAssets}>>();
  function add(bucket:string,path:string,id:string,kind:keyof PlaybackAssets){
    const paths=buckets.get(bucket)??new Map();
    paths.set(path,{id,kind});
    buckets.set(bucket,paths);
  }
  for(const row of rows){
    if(!row.drive_file_id?.trim())continue;
    const path=previewObjectPath(row);
    if(path){add(PREVIEW_BUCKET,path,row.id,'media');mediaPaths[row.id]=path;}
    if(row.thumbnail_path==='assets/'+row.id+'.jpg')add(assetThumbnailBucketName(),row.thumbnail_path,row.id,'posters');
    else if(path&&row.mime_type.toLowerCase().startsWith('video/'))add(PREVIEW_BUCKET,path+'.jpg',row.id,'posters');
  }
  const baseKey=timeline && baseSequenceKey(timeline);
  const base=timeline && baseKey && basePreviewPath(timeline,mediaPaths);
  if(base && baseKey)add(PREVIEW_BUCKET,base,baseKey,'base');
  await Promise.all([...buckets].map(async ([bucket,paths])=>{
    const names=[...paths.keys()];
    for(let i=0;i<names.length;i+=100){
      const {data}=await db.storage.from(bucket).createSignedUrls(names.slice(i,i+100),3600);
      for(const row of data??[]){
        const entry=row.path && paths.get(row.path);
        if(!entry || !row.signedUrl || row.error)continue;
        if(entry.kind==='base')out.base={key:entry.id,url:row.signedUrl};
        else out[entry.kind][entry.id]=row.signedUrl;
      }
    }
  }));
  return out;
}

// Resolve a flattened preview only for the exact saved revision. Strip the
// job's copy of the timeline and avoid sending the complete specification twice.
export async function initialJob(db:SupabaseClient,id:string,instructions:Record<string,unknown>|null) {
  if(!instructions?.timelineRevision)return null;
  const {data,error}=await db.from('production_jobs')
    .select('status,error_message,output_video_url,updated_at,render_log,render_strategy,reel_specification')
    .eq('post_candidate_id',id).eq('production_type','reel')
    .order('updated_at',{ascending:false}).limit(1).maybeSingle();
  if(error)return undefined;
  if(!data || !matchesTimelineRevision(instructions,data.reel_specification))return null;
  if(data.status==='produced' && data.render_strategy!==TIMELINE_RENDER_STRATEGY)return null;
  return { status:data.status,error_message:data.error_message,output_video_url:data.output_video_url,
    updated_at:data.updated_at,render_log:data.render_log,reel_specification:{timelineRevision:instructions.timelineRevision} };
}

export async function withDeadline<T>(promise:Promise<T>,fallback:T,ms=1600):Promise<T>{
  let timer:ReturnType<typeof setTimeout>|undefined;
  try {
    return await Promise.race([promise,new Promise<T>(resolve=>{timer=setTimeout(()=>resolve(fallback),ms);})]);
  }catch{return fallback;}
  finally{clearTimeout(timer);}
}

// Ingestion normally has the proxies ready. A save is a repair path for
// older library clips, or for a different continuous rapid-cut sequence.
export function queuePreviewBuild(t:ReelTimeline,previous?:ReelTimeline){
  if(!isGithubDispatchConfigured())return;
  const known=new Set(previous?timelineAssetIds(previous):[]);
  const added=timelineAssetIds(t).filter(id=>!known.has(id));
  const key=baseSequenceKey(t);
  const sequence=key && (!previous || key!==baseSequenceKey(previous));
  if(!added.length && !sequence)return;
  try {
    after(async()=>{
      try{
        const db=getSupabaseServiceRole();
        const rows=await playbackRows(db,sequence?timelineAssetIds(t):added);
        const present=await playbackForRows(db,rows,sequence?t:undefined);
        if((!sequence||present.base) && rows.every(row=>
          !added.includes(row.id)||!previewObjectPath(row)||present.media[row.id]))return;
      }catch{/* Repair can still be dispatched if the optional lookup failed. */}
      await dispatchPreviewRepair();
    });
  } catch {
    // Outside a Next request (including the offline harness), no scheduler
    // may be available. The edit has already been saved successfully.
    console.warn('[reel previews] background scheduler unavailable');
  }
}

// Only the workflow name crosses into the public Actions repository. The
// worker resolves eligible recent sources from Studio's private database.
export async function dispatchPreviewRepair(){
  const result=await dispatchGithubWorkflow('reel-previews.yml').catch(()=>null);
  if(!result?.ok)console.warn('[reel previews] original media remains available');
}
