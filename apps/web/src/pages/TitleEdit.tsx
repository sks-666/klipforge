import React,{useState} from 'react';
import {createPortal} from 'react-dom';
import {Pencil} from 'lucide-react';
import {apiFetch} from '../lib/api';

export function TitleEdit({kind,id,value,onSaved}:{kind:'project'|'video';id:string;value:string;onSaved:(name:string)=>void}){
  const [draft,setDraft]=useState<string|null>(null);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const label='Edit '+kind+' title';
  async function submit(e:React.FormEvent){
    e.preventDefault();
    const title=draft?.trim();
    if(!title||busy)return;
    setBusy(true);
    try{
      const project=kind==='project';
      const r=await apiFetch('/api/v1/'+(project?'projects/':'clips/')+encodeURIComponent(id),{
        method:'PATCH',body:JSON.stringify(project?{name:title}:{title})
      });
      if(project?r.count!==1:r.clip?.title!==title)throw Error('This item is no longer available.');
      onSaved(title);
      setDraft(null);
    }catch(e){setError((e as Error).message)}
    finally{setBusy(false)}
  }
  return <div className="flex items-center min-w-0 flex-1 gap-1" onClick={e=>e.stopPropagation()}>
    <button type="button" aria-label={label+' · '+value} title={label} className="flex items-center gap-2 min-w-0 max-w-full text-left text-sm font-bold py-1" onClick={()=>{setDraft(value);setError('')}}>
      <span className="truncate">{value||'Untitled'}</span><Pencil className="w-4 h-4 shrink-0 text-violet-500"/>
    </button>
    {draft!==null&&createPortal(<dialog ref={el=>{if(el&&!el.open)el.showModal()}} aria-label={label} onCancel={e=>{e.preventDefault();if(!busy)setDraft(null)}} onKeyDown={e=>e.stopPropagation()} className="m-auto rounded-2xl p-5 w-[min(92vw,440px)] bg-white dark:bg-zinc-900 text-zinc-900 dark:text-white backdrop:bg-black/60">
      <form onSubmit={submit} className="space-y-4">
        <label className="block font-semibold">{label}
          <input autoFocus onFocus={e=>e.target.select()} value={draft} disabled={busy} onChange={e=>{setDraft(e.target.value);setError('')}} className="mt-3 block w-full bg-transparent text-base font-normal border rounded-xl px-3 py-3 focus:ring-2 focus:ring-violet-500"/>
        </label>
        {error&&<p role="alert" className="text-sm text-rose-600">{error}</p>}
        <div className="flex justify-end gap-3 text-sm font-semibold">
          <button type="button" disabled={busy} onClick={()=>setDraft(null)} className="p-3">Cancel</button>
          <button disabled={busy||!draft.trim()} className="px-5 py-3 bg-violet-700 rounded-xl text-white disabled:opacity-40">{busy?'Saving…':'Save title'}</button>
        </div>
      </form>
    </dialog>,document.body)}
  </div>
}
