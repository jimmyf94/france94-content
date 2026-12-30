'use client';

import { useEffect, useMemo, useState } from 'react';
import { clipAt, clipFrames, getTimelineLayers, timelineFrames, type ReelTimeline, type TimelineOverlay } from '@fr94/reel-timeline';
import { makePreset, parsePresetDraft, type PresetDraft, type ReelPreset } from '@fr94/reel-presets';
import { FONT_CATALOG } from '@fr94/reel-font-catalog';
import { FontSample } from './TimelineFontPicker';
import { GradientPreview } from './TimelineGradient';
import css from './TimelinePresets.module.css';

export type PresetView = 'presets' | PresetDraft['kind'];
type Props = {
  timeline:ReelTimeline; selected:string; frame:number; view:PresetView; offline?:boolean;
  chosen:string[]; onChoose:(ids:string[])=>void; onToggle:(id:string)=>void;
  onView:(view:PresetView)=>void; onClose:()=>void; onApply:(preset:PresetDraft)=>void;
};
const url='/api/content-review/presets';
const seconds=(frame:number)=>(frame/30).toFixed(2)+'s';
const duration=(p:PresetDraft)=>Math.max(...p.layers.map(o=>o.end));
const message=(error:unknown)=>error instanceof Error ? error.message : 'Could not open presets.';
const font=(o:TimelineOverlay)=>FONT_CATALOG.find(f=>f.id===(o.font??'sans'))?.name??'Uploaded font';
const details=(o:TimelineOverlay)=>o.kind==='text'?font(o)+' · '+o.size+' px':
  o.gradient?'Gradient · '+o.gradient.extent+'%':o.video?'Video':o.imageBox?'Image':'Artwork';

async function request<T>(path:string,method='GET',body?:PresetDraft):Promise<T>{
  const res=await fetch(path,{method,cache:'no-store',credentials:'same-origin',
    ...(body?{headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{})});
  const data=await res.json().catch(()=>null);
  if(!res.ok||!data)throw new Error(data?.error||'Preset library unavailable. Try again.');
  return data;
}

function Sample({cue:o}:{cue:TimelineOverlay}){
  return <span className={css.sample} aria-hidden="true" style={{
    color:o.color,backgroundColor:o.background??'#3a3b42',
    textShadow:o.outline?'0 0 2px '+o.outline:undefined}}>
    {o.kind==='text'?<FontSample id={o.font??'sans'} weight={o.weight} italic={o.italic}/>:
      o.kind==='gradient'?<GradientPreview cue={o} visible/>:
      <img alt="" loading="lazy" src={'/api/content-assets/'+o.assetId+(o.video?'/poster':'/thumb')}/>}
  </span>;
}

function Summary({preset:p}:{preset:PresetDraft}){
  const first=p.layers.find(o=>o.kind==='text')??p.layers[0];
  const n=p.layers.length;
  return <div className={css.summary}>
    <Sample cue={first}/>
    <div><strong>{p.name}</strong>
      <small>{p.kind==='style'?details(first):n===1?details(first)+' · '+seconds(duration(p)):
        n+' layers · '+seconds(duration(p))}</small>
    </div>
  </div>;
}

export function TimelinePresets({timeline:t,selected,frame,view,chosen,onChoose,onToggle,onView,onApply,onClose,offline}:Props){
  const layers=useMemo(()=>getTimelineLayers(t).sort((a,b)=>a.start-b.start),[t]);
  const cue=layers.find(o=>o.id===selected);
  const target=cue?.kind==='text'?cue:null;
  const [list,setList]=useState<ReelPreset[]>([]);
  const [loading,setLoading]=useState(false);
  const [name,setName]=useState('');
  const [query,setQuery]=useState('');
  const [error,setError]=useState('');
  const [busy,setBusy]=useState(false);
  const [notice,setNotice]=useState('');
  const [editing,setEditing]=useState<ReelPreset|null>(null);
  const [confirm,setConfirm]=useState('');
  const [reload,setReload]=useState(0);
  const remaining=timelineFrames(t)-frame;
  const shot=clipAt(t,frame);
  const selectedLayers=layers.filter(o=>chosen.includes(o.id));
  const span=selectedLayers.length?Math.max(...selectedLayers.map(o=>o.end))-selectedLayers[0].start:0;
  const filtered=list.filter(p=>p.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));

  useEffect(()=>{
    if(offline||view!=='presets')return;
    let live=true;
    setLoading(true);
    request<{presets:ReelPreset[]}>(url).then(r=>{if(live)setList(r.presets);})
      .catch(e=>{if(live)setError(message(e));}).finally(()=>{if(live)setLoading(false);});
    return ()=>{live=false;};
  },[view,reload,offline]);

  function change(next:PresetView){
    setError('');setNotice('');setEditing(null);setConfirm('');setQuery('');setName('');onView(next);
  }
  async function save(){
    if(view==='presets'||busy)return;
    setError('');setBusy(true);
    try{
      const data=makePreset(t,view==='style'?[selected]:chosen,view,name);
      const {preset}=await request<{preset:ReelPreset}>(url,'POST',data);
      setList(old=>[preset,...old]);
      change('presets');setNotice('Saved “'+preset.name+'” for all Reels.');
    }catch(e){setError(message(e));}finally{setBusy(false);}
  }
  async function remove(p:ReelPreset){
    setBusy(true);setError('');setNotice('');
    try{
      await request(url+'?id='+encodeURIComponent(p.id),'DELETE');
      setList(old=>old.filter(item=>item.id!==p.id));setConfirm('');
    }catch(e){setError(message(e));}finally{setBusy(false);}
  }
  function apply(p:ReelPreset){
    try{onApply(parsePresetDraft({name:p.name,kind:p.kind,layers:p.layers}));}
    catch(e){setError(message(e));}
  }
  function insertLabel(p:ReelPreset){
    if(p.kind==='style')return target?'Apply style':'Add styled text';
    return duration(p)>remaining?'Fit to '+seconds(remaining):'Insert';
  }
  function item(p:ReelPreset){
    const changes=p.kind==='component'&&p.layers.some(o=>o.kind==='text');
    return <li key={p.id} className={css.card}>
      <Summary preset={p}/>
      {confirm===p.id?<div>
        <p>Remove this preset? Existing Reels keep their layers.</p>
        <div className={css.actions}>
          <button onClick={()=>setConfirm('')}>Cancel</button>
          <button className={css.danger} onClick={()=>void remove(p)}>Delete preset</button>
        </div>
      </div>:<div className={css.actions}>
        <button className={css.primary} onClick={()=>apply(p)}>{insertLabel(p)}</button>
        {changes&&<button onClick={()=>{setEditing(p);setError('');setNotice('');}}>Edit words</button>}
        <button className={css.delete} aria-label={'Remove '+p.name} title="Remove preset"
          disabled={loading} onClick={()=>setConfirm(p.id)}>×</button>
      </div>}
    </li>;
  }
  function group(kind:PresetDraft['kind']){
    const items=filtered.filter(p=>p.kind===kind);
    if(!items.length)return null;
    return <section><h4>{kind==='style'?'Text styles':'Components'} · {items.length}</h4>
      <ul className={css.list}>{items.map(item)}</ul></section>;
  }
  return <div className={css.panel}>
    <header>
      <h3>{view==='style'?'Save text style':view==='component'?'Save component':editing?'Edit words':'Presets'}</h3>
      <button aria-label="Close presets" onClick={onClose}>×</button>
    </header>
    {error&&<div className={css.error} role="alert">{error}
      {view==='presets'&&!editing&&<button onClick={()=>{setError('');setReload(v=>v+1);}}>Retry</button>}</div>}
    {offline?<p>Open Studio online to use presets across Reels.</p>:
    <fieldset key={view+(editing?.id??'')} className={css.body} disabled={busy}>
      {view!=='presets'?<form className={css.form} onSubmit={e=>{e.preventDefault();void save();}}>
        <label>Preset name
          <input type="text" maxLength={80} required autoFocus value={name}
            placeholder={view==='style'?'e.g. Chiffres clés':'e.g. Ouverture · fond bleu'}
            onChange={e=>setName(e.target.value)}/>
        </label>
        {view==='style'&&target?<><div className={css.preview}><Sample cue={target}/>{details(target)}</div>
          <p>Keep this font, size, colour, box, placement and effects. Each title keeps its own words and timing.</p></>:
        <>
          <p>Choose layers here or on the timeline. Their wording, sizes, positions and timing stay together.</p>
          <div className={css.actions}>
            <button type="button" onClick={()=>onChoose(layers.filter(o=>o.start<shot.start+clipFrames(shot.item)&&o.end>shot.start).map(o=>o.id))}>This shot</button>
            <button type="button" onClick={()=>onChoose(layers.map(o=>o.id))}>All layers</button>
            <button type="button" onClick={()=>onChoose([])}>Clear</button>
          </div>
          <div className={css.choices}>
            {layers.map(o=><label key={o.id} data-picked={chosen.includes(o.id)}>
              <input type="checkbox" checked={chosen.includes(o.id)} onChange={()=>onToggle(o.id)}/>
              <div><strong>{o.text||details(o)}</strong><small>{details(o)} · {seconds(o.start)}–{seconds(o.end)}</small></div>
            </label>)}
          </div>
          <small>{chosen.length} of 48 layers · {seconds(span)}</small>
        </>}
        <div className={css.actions}>
          <button type="button" onClick={()=>change('presets')}>Back</button>
          <button type="submit" className={css.primary} disabled={!name.trim()||(view==='component'&&(!chosen.length||chosen.length>48))}>
            {busy?'Saving…':view==='style'?'Save style':'Save component'}</button>
        </div>
      </form>:editing?<div className={css.form}>
        <Summary preset={editing}/>
        <p>These words apply to this copy only. The saved component stays the same.</p>
        {editing.layers.map(o=>o.kind==='text'&&<label key={o.id}>{details(o)} · +{seconds(o.start)}
          <textarea value={o.text} maxLength={400} rows={2} onChange={e=>{
            const text=e.target.value;
            setEditing({...editing,layers:editing.layers.map(q=>q.id===o.id?{...q,text}:q)});
          }}/></label>)}
        <div className={css.actions}>
          <button onClick={()=>{setEditing(null);setError('');}}>Back</button>
          <button className={css.primary} onClick={()=>apply(editing)}>{insertLabel(editing)}</button>
        </div>
      </div>:<>
        <div className={css.actions}>
          {target&&<button onClick={()=>change('style')}>Save style</button>}
          <button onClick={()=>change('component')} disabled={!layers.length}>Save component</button>
        </div>
        {notice&&<p role="status" className={css.success}>{notice}</p>}
        {list.length>3&&<input type="search" aria-label="Search presets" placeholder="Search presets" value={query} onChange={e=>setQuery(e.target.value)}/>}
        {loading&&!list.length?<p role="status">Opening presets…</p>:
          list.length?<><p>{target?'Styles apply to the selected title. ':'Styles add a new title. '}Components start at {seconds(frame)}.</p>
            {group('style')}{group('component')}{!filtered.length&&<p>No matching presets.</p>}</>:
          !error&&<><h4>Reuse across Reels</h4>
            <p>Select a text layer to save its style. Save a component to keep several titles, a graphic or a gradient with their original timing.</p>
            {!layers.length&&<p>Add a layer to get started.</p>}</>}
      </>}
    </fieldset>}
  </div>;
}
