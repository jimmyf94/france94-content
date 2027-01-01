'use client';

import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { reelImportFormat } from '@/lib/reel-import-formats';
import type { Insertion, MediaRole } from '@/lib/reel-insert';
import { MAX_PREVIEW_SOURCE_SECONDS, TIMELINE_FPS } from '@fr94/reel-timeline';
import type { PlaybackAssets } from '@/lib/timeline-playback';
import { REEL_IMPORT_ACCEPT, REEL_IMPORT_MAX_BYTES, uploadReelAsset, waitForImportPreviews } from './uploadReelAsset';
import css from './TimelineImport.module.css';

type Row = { file:File; role:MediaRole; options:MediaRole[]; error?:string; uploaded?:Insertion['source'] };
const labels = {shot:'Main shot',video:'Video layer',graphic:'Graphic',audio:'Audio track'};
function prepare(file:File, initial:boolean):Row {
  try {
    const {kind,ext}=reelImportFormat(file.name);
    if(!file.size || file.size>REEL_IMPORT_MAX_BYTES) throw new Error('Choose a non-empty file up to 300 MiB.');
    if(initial && kind==='audio') throw new Error('Add audio in the editor after creating your Reel.');
    const options:MediaRole[]=initial?['shot']:kind==='audio'?['audio']:kind==='image'?['shot','graphic']:['shot','video'];
    return {file,options,role:!initial && ext==='webm'?'video':options[0]};
  } catch(e) { return {file,role:'shot',options:[],error:(e as Error).message}; }
}

export function TimelineImport({initial=false,disabled=false,onOpen,onInsert}:{
  initial?:boolean; disabled?:boolean; onOpen?:()=>void; onInsert:(items:Insertion[],previews?:PlaybackAssets)=>void;
}) {
  const input=useRef<HTMLInputElement>(null);
  const dialog=useRef<HTMLDialogElement>(null);
  const controller=useRef<AbortController|null>(null);
  const [preparing,setPreparing]=useState<AbortController|null>(null);
  const [rows,setRows]=useState<Row[]>([]);
  const [dragging,setDragging]=useState(false);
  const [error,setError]=useState('');
  const [progress,setProgress]=useState('');
  const open=rows.length>0;
  const choose=(files:File[])=>{
    if(!files.length || controller.current || disabled)return;
    onOpen?.();setError('');
    setRows(old=>[...old,...files.map(file=>prepare(file,initial))]);
  };
  useEffect(()=>{
    if(open) dialog.current?.showModal();
    return ()=>dialog.current?.close();
  },[open]);
  useEffect(()=>()=>controller.current?.abort(),[]);
  useEffect(()=>{
    const over=(e:DragEvent)=>{
      if(!e.dataTransfer?.types.includes('Files'))return;
      e.preventDefault();
      e.dataTransfer.dropEffect=disabled || controller.current?'none':'copy';
      if(!disabled && !open)setDragging(true);
    };
    const leave=(e:DragEvent)=>{if(!e.relatedTarget)setDragging(false);};
    const drop=(e:DragEvent)=>{
      setDragging(false);
      if(!e.dataTransfer?.types.includes('Files'))return;
      e.preventDefault();
      choose(Array.from(e.dataTransfer.files));
    };
    window.addEventListener('dragover',over);
    window.addEventListener('dragleave',leave);
    window.addEventListener('drop',drop);
    return ()=>{
      window.removeEventListener('dragover',over);
      window.removeEventListener('dragleave',leave);
      window.removeEventListener('drop',drop);
    };
  });
  const close=()=>{controller.current?.abort();setRows([]);setError('');};
  async function submit(){
    if(controller.current)return;
    const upload=controller.current=new AbortController();
    setError('');
    const items:Insertion[]=[];
    try{
      for(const [i,row] of rows.entries()){
        const report=(v:number)=>setProgress('Importing '+(i+1)+' of '+rows.length+' · '+Math.round(v*100)+'%');
        report(0);
        const source=row.uploaded??await uploadReelAsset(row.file,report,upload.signal);
        if(upload.signal.aborted)return;
        setRows(list=>list.map((r,j)=>i===j?{...r,uploaded:source}:r));
        items.push({source,role:row.role});
      }
      const ids=items.map(i=>i.source).filter(s=>s.kind==='video' &&
        s.sourceFrames<=MAX_PREVIEW_SOURCE_SECONDS*TIMELINE_FPS).map(s=>s.assetId);
      let previews:PlaybackAssets|undefined;
      if(ids.length){
        const skip=new AbortController();
        setPreparing(skip);
        previews=await waitForImportPreviews(ids,
          (n,total)=>setProgress('Preparing previews · '+n+'/'+total),AbortSignal.any([upload.signal,skip.signal]));
      }
      if(upload.signal.aborted)return;
      onInsert(items,previews);
      setRows([]);
    }catch(e){if(!upload.signal.aborted)setError((e as Error).message);}
    finally{controller.current=null;setPreparing(null);setProgress('');}
  }
  return <>
    <input hidden ref={input} type="file" multiple
      accept={initial?REEL_IMPORT_ACCEPT.split(',').filter(x=>!['.mp3','.m4a','.wav'].includes(x)).join(','):REEL_IMPORT_ACCEPT}
      onChange={e=>{choose(Array.from(e.target.files??[]));e.target.value='';}} />
    <button type="button" className={css.trigger} disabled={disabled}
      title="Drop files anywhere or choose them from your device" onClick={()=>input.current?.click()}>
      {initial?'Choose files':'↑ Import'}</button>
    {dragging && createPortal(<div className={css.drop}>Drop to import {initial?'shots':'media'}</div>,document.body)}
    {open && createPortal(<dialog className={css.dialog} ref={dialog} aria-label="Import media" onCancel={close}>
      <h2>Import media</h2>
      <p>{initial?'Shots appear in file order. Add overlays and sound in the editor.':
        'Shots go after the current shot, up to 5s each. Layers and audio start at the playhead. Choose Video layer to keep WebM transparency over your footage.'}</p>
      <div className={css.list}>
        {rows.map((row,i)=><div key={i} className={css.row}>
          <div><strong title={row.file.name}>{row.file.name}</strong>
            <small>{row.uploaded?'In library':(row.file.size/1048576).toFixed(1)+' MiB'}</small>
            {row.error && <p role="alert">{row.error}</p>}</div>
          {row.options.length>1?<select disabled={!!progress} value={row.role} aria-label={'Track for '+row.file.name}
            onChange={e=>setRows(rows.map((r,j)=>i===j?{...r,role:e.target.value as MediaRole}:r))}>
            {row.options.map(k=><option key={k} value={k}>{labels[k]}</option>)}</select>
            :!row.error && <span>{labels[row.role]}</span>}
          <button type="button" disabled={!!progress} aria-label={'Remove '+row.file.name}
            onClick={()=>setRows(rows.filter((_,j)=>i!==j))}>×</button>
        </div>)}
      </div>
      <p>Up to 300 MiB per file. Completed uploads stay in your media library.</p>
      {error && <p role="alert">{error}</p>}
      <footer>
        <button type="button" onClick={close}>Cancel</button>
        {preparing && <button type="button" onClick={()=>preparing.abort()}>Use originals now</button>}
        <button type="button" disabled={!!progress||rows.some(r=>r.error)} onClick={submit}>
          {progress || (rows.every(r=>r.uploaded)?'Add to Reel':'Import '+rows.length+(rows.length===1?' file':' files'))}</button>
      </footer>
    </dialog>,document.body)}
  </>;
}
