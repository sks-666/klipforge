import React,{useEffect,useState} from 'react';
import {createPortal} from 'react-dom';
import {apiFetch} from '../lib/api';
import {TitleEdit} from './TitleEdit';
import {BulkDeleteDialog, DeletionToolbar, formatDiskSpace, useDeletionSelection} from './BulkDelete';
import type {DeletionItem} from './BulkDelete';

type Status={sceneSeconds?:number;reason?:string;mode?:string;lastClip?:string;count?:number;notice?:string;running:boolean;message:string;seconds:number;saving?:boolean};
type SavedClip = { id: string; projectId: string; title: string; projectTitle: string; removed: boolean };
export function LivePanel(){
  const [status,setStatus]=useState<Status>({running:false,message:'',seconds:0});
  const [url,setUrl]=useState('');
  const [fight,setFight]=useState(false);
  const [funny,setFunny]=useState(false);
  const [text,setText]=useState('');
  const [busy,setBusy]=useState('');
  const [error,setError]=useState('');
  const [savedClips, setSavedClips] = useState<SavedClip[] | null>(null);
  const [listError, setListError] = useState(false);
  const [listRevision, setListRevision] = useState(0);
  const [deleteTarget, setDeleteTarget] = useState<SavedClip | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState('');
  const [deleteMessage, setDeleteMessage] = useState('');
  const [permanent, setPermanent] = useState(false);
  const [clipSearch, setClipSearch] = useState('');
  const [showRemoved, setShowRemoved] = useState(false);
  const selection = useDeletionSelection();
  const [bulkItems, setBulkItems] = useState<DeletionItem[] | null>(null);
  const [offline,setOffline]=useState(false);
  const active=!!status.message;
  useEffect(()=>{
    if(busy)return;
    let cancelled=false;
    let timer:number;
    async function poll(){
      try{
        const state=await apiFetch<Status>('/api/v1/live');
        if(!cancelled){setStatus(state);setOffline(false)}
      }catch{if(!cancelled)setOffline(true)}
      if(!cancelled)timer=window.setTimeout(poll,active?1800:6000);
    }
    void poll();
    return ()=>{cancelled=true;clearTimeout(timer)};
  },[busy,active]);
  useEffect(() => {
    const controller = new AbortController();
    apiFetch<{ clips: SavedClip[] }>('/api/v1/live/clips?includeRemoved=1', { signal: controller.signal })
      .then(({ clips }) => {
        if (controller.signal.aborted) return;
        setSavedClips(clips);
        setListError(false);
      })
      .catch(() => {
        if (!controller.signal.aborted) setListError(true);
      });
    return () => controller.abort();
  }, [status.lastClip, listRevision]);
  const clipQuery = clipSearch.trim().toLowerCase();
  const visibleClips = savedClips?.filter(clip =>
    Boolean(clip.removed) === showRemoved &&
    (clip.title.toLowerCase().includes(clipQuery) || clip.projectTitle.toLowerCase().includes(clipQuery))
  );
  const selectedClips = savedClips?.filter(clip => selection.ids.includes(clip.id)) ?? [];

  function saveTitle(id: string, field: 'title' | 'projectTitle', title: string) {
    setSavedClips(clips => clips?.map(clip => clip.id === id ? { ...clip, [field]: title } : clip) ?? null);
    setListRevision(revision => revision + 1);
  }

  async function confirmDelete() {
    if (!deleteTarget || deleting) return;
    const { id } = deleteTarget;
    setDeleting(true);
    setDeleteError('');
    try {
      const result = await apiFetch<{ bytesFreed?: number }>(
        '/api/v1/live/clips/' + encodeURIComponent(id) + (permanent ? '?files=1' : ''),
        { method: 'DELETE' },
      );
      setSavedClips(clips => {
        if (!clips) return null;
        return permanent
          ? clips.filter(clip => clip.id !== id)
          : clips.map(clip => clip.id === id ? { ...clip, removed: true } : clip);
      });
      setListRevision(revision => revision + 1);
      setDeleteTarget(null);
      const bytes = result.bytesFreed ?? 0;
      const size = bytes >= 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : `${Math.ceil(bytes / 1000)} KB`;
      setDeleteMessage(permanent
        ? (bytes > 0 ? `Clip deleted permanently. Removed ${size} of local files.` : 'Clip deleted permanently.')
        : 'Clip moved to Removed clips.');
    } catch (error) {
      setDeleteError((error as Error).message);
    } finally {
      setDeleting(false);
    }
  }

  async function action(op:string,seconds?:number){
    setError('');setBusy(op);
    try{
      const result=await apiFetch('/api/v1/live/'+op,{method:'POST',body:JSON.stringify(op==='start'?{url:url.trim(),filters:{fight,funny,text:text.trim()}}:{seconds})},0);
      if(op==='clip'){
        setListRevision(revision => revision + 1);
      } else setStatus(result);
    }catch(e){setError((e as Error).message)}
    finally{setBusy('')}
  }
  const button='rounded-xl px-4 py-3 text-sm font-semibold bg-[#5b3bb5] text-white disabled:opacity-40';
  return <section aria-label="Live clipping" className="rounded-2xl border border-zinc-200 dark:border-zinc-700 p-5 space-y-3 bg-white dark:bg-zinc-900">
    <div className="flex flex-wrap justify-between items-center gap-2">
      <h2 className="font-bold text-lg flex gap-2 items-center"><span className={'rounded-full w-2.5 h-2.5 '+(status.running?'bg-rose-500':'bg-zinc-400')}/>Live clipping</h2>
      {active&&<button className="text-sm py-2 font-semibold text-rose-600" disabled={!!busy||status.saving} onClick={()=>action('stop')}>{status.running?'Stop & clear buffer':status.seconds?'Clear session':'Try another link'}</button>}
    </div>
    {!active&&<fieldset className="space-y-2 text-sm">
      <legend className="font-semibold">Auto-save matching moments</legend>
      <div className="flex flex-wrap gap-4">
        <label><input type="checkbox" checked={fight} onChange={e=>setFight(e.target.checked)}/> Intense fights</label>
        <label><input type="checkbox" checked={funny} onChange={e=>setFunny(e.target.checked)}/> Funny moments</label>
      </div>
      <input className="w-full rounded-xl border bg-transparent p-3" aria-label="Custom spoken or on-screen phrase" placeholder="Spoken or on-screen phrase, e.g. Victory Royale" maxLength={80} value={text} onChange={e=>setText(e.target.value)}/>
      <p className="text-xs text-zinc-500">A match starts a scene with lead-in footage. Saving waits for activity to settle. Matches English speech or visible text. Fights use gunfire and motion. Funny moments use laughter or captions. Leave blank for manual clipping.</p>
    </fieldset>}
    {!active?<form className="flex flex-col sm:flex-row gap-2" onSubmit={e=>{e.preventDefault();void action('start')}}>
      <input className="rounded-xl border bg-transparent p-3 text-sm flex-1 min-w-0" aria-label="Live stream URL" type="url" required placeholder="Paste YouTube, Twitch, Kick or HLS URL" value={url} onChange={e=>setUrl(e.target.value)}/>
      <button className={button} disabled={!!busy||!url.trim()}>{fight||funny||text.trim()?'Start auto-clipping':'Start buffering'}</button>
    </form>:<>
      <p role="status" className="text-sm">{status.message} · {status.seconds}s buffered</p>
      <progress className="w-full accent-violet-600 h-2" value={status.seconds} max={60} aria-label="Seconds buffered"/>
      {status.mode?<div className="text-sm break-words">Watching for {status.mode} · {status.count} saved
        {!!status.sceneSeconds&&!status.saving&&<p role="status">Following scene · {status.sceneSeconds}s · Saves after activity ends. Stopping discards the unfinished scene.</p>}
        {status.notice&&<p role="alert">{status.notice}</p>}
        {status.lastClip&&savedClips?.some(clip => clip.id === status.lastClip && !clip.removed)&&<a className="block text-violet-600 py-2" href={'/editor?clipId='+status.lastClip} target="_blank" rel="noopener">Edit latest match · {status.reason} ↗</a>}
      </div>:<div className="flex gap-2 flex-wrap">{[15,30,60].map(n=><button key={n} className={button} disabled={!!busy||status.saving||status.seconds<n} onClick={()=>action('clip',n)}>Save last {n}s</button>)}</div>}
    </>}
    <p className="text-xs text-zinc-500">{active?'Your Mac buffers up to 60 seconds from the latest complete segment. Sessions stop after 4 hours. Ended buffers expire in 10 minutes.':'Paste a YouTube live link, Twitch or Kick channel, or direct .m3u8 URL. Use public streams you have permission to record.'}</p>
    {(busy==='clip'||status.saving)&&<p role="status">Saving clip…</p>}
    <div className="space-y-2 border-t border-zinc-200 pt-3 dark:border-zinc-700">
      <h3 className="text-sm font-bold">Saved clips</h3>
      <div className="flex flex-wrap items-center gap-3">
        <input
          type="search"
          aria-label="Search live clips"
          placeholder="Search clip or project titles"
          value={clipSearch}
          onChange={event => setClipSearch(event.target.value)}
          className="w-full rounded-xl border bg-transparent px-3 py-2.5 text-sm sm:max-w-sm"
        />
        <label className="flex items-center gap-2 py-2 text-sm">
          <input type="checkbox" checked={showRemoved} onChange={event => setShowRemoved(event.target.checked)} />
          Show removed clips
        </label>
      </div>
      {deleteMessage && <p role="status" className="text-sm text-zinc-500">{deleteMessage}</p>}
      <DeletionToolbar
        count={selectedClips.length}
        visibleCount={visibleClips?.length ?? 0}
        onSelectVisible={() => selection.selectVisible(visibleClips?.map(clip => clip.id) ?? [])}
        onClear={selection.clear}
        onReview={() => setBulkItems(selectedClips.map(clip => ({ id: clip.id, title: clip.title })))}
      />
      {listError ? (
        <div role="alert" className="text-sm text-rose-600">
          Could not load saved clips.{' '}
          <button type="button" className="underline" onClick={() => setListRevision(revision => revision + 1)}>Retry</button>
        </div>
      ) : savedClips === null ? (
        <p role="status" className="text-sm text-zinc-500">Loading saved clips…</p>
      ) : visibleClips?.length === 0 ? (
        <p role="status" className="text-sm text-zinc-500">
          {clipQuery ? 'No live clips match your search.' : showRemoved ? 'No removed clips.' : 'No saved live clips yet.'}
        </p>
      ) : null}
      {visibleClips && visibleClips.length > 0 && (
        <ul className="max-h-80 divide-y overflow-y-auto dark:divide-zinc-700">
          {visibleClips.map(clip => (
            <li key={clip.id} className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:gap-4">
              <label className="flex w-fit items-center gap-2 p-2 text-xs sm:shrink-0">
                <input type="checkbox" aria-label={'Select clip · ' + clip.title}
                  checked={selection.ids.includes(clip.id)} onChange={() => selection.toggle(clip.id)} />
                Select
              </label>
              <div className="grid min-w-0 flex-1 gap-2 sm:grid-cols-2">
                <div className="min-w-0">
                  <p className="text-xs text-zinc-500">Video title</p>
                  {clip.removed ? <p className="break-words text-sm font-semibold">{clip.title}</p> : (
                    <TitleEdit kind="video" id={clip.id} value={clip.title}
                      onSaved={title => saveTitle(clip.id, 'title', title)} />
                  )}
                </div>
                <div className="min-w-0">
                  <p className="text-xs text-zinc-500">Project title</p>
                  {clip.removed ? <p className="break-words text-sm font-semibold">{clip.projectTitle}</p> : (
                    <TitleEdit kind="project" id={clip.projectId} value={clip.projectTitle}
                      onSaved={title => saveTitle(clip.id, 'projectTitle', title)} />
                  )}
                </div>
              </div>
              <div className="flex flex-wrap gap-x-4 text-sm font-semibold text-[#5b3bb5] dark:text-violet-300">
                {!clip.removed && <>
                  <a className="py-2 hover:underline" href={'/editor?clipId='+encodeURIComponent(clip.id)} target="_blank" rel="noopener">Open video ↗</a>
                  <a className="py-2 hover:underline" href={'/project/'+encodeURIComponent(clip.projectId)} target="_blank" rel="noopener">Open project ↗</a>
                </>}
                <button
                  type="button"
                  className="py-2 text-rose-700 hover:underline dark:text-rose-300"
                  aria-label={(clip.removed ? 'Delete permanently · ' : 'Delete saved clip · ') + clip.title}
                  onClick={() => {
                    setDeleteMessage('');
                    setDeleteError('');
                    setPermanent(clip.removed);
                    setDeleteTarget(clip);
                  }}
                >
                  {clip.removed ? 'Delete permanently' : 'Delete'}
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
    {bulkItems && (
      <BulkDeleteDialog scope="live" items={bulkItems} onClose={() => setBulkItems(null)}
        onDeleted={result => {
          const ids = new Set(bulkItems.map(item => item.id));
          setSavedClips(clips => clips?.filter(clip => !ids.has(clip.id)) ?? null);
          selection.clear();
          setBulkItems(null);
          setListRevision(revision => revision + 1);
          setDeleteMessage(`Deleted ${result.deleted} permanently. Estimated space freed: ${formatDiskSpace(result.estimatedBytes)}.`);
        }} />
    )}
    {deleteTarget && createPortal(
      <dialog
        ref={dialog => { if (dialog && !dialog.open) dialog.showModal(); }}
        aria-label="Delete saved clip"
        onCancel={event => { event.preventDefault(); if (!deleting) setDeleteTarget(null); }}
        className="m-auto w-[min(92vw,440px)] space-y-4 rounded-2xl bg-white p-5 text-zinc-900 backdrop:bg-black/60 dark:bg-zinc-900 dark:text-white"
      >
        <h3 className="font-bold">Delete saved clip?</h3>
        <p className="break-words text-sm">
          Remove <strong>{deleteTarget.title}</strong> and its linked project from Live Clipping?
        </p>
        {!deleteTarget.removed && (
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={permanent} disabled={deleting}
              onChange={event => setPermanent(event.target.checked)} />
            Permanently delete local clip files
          </label>
        )}
        <p className="text-sm">
          {permanent
            ? 'This removes the clip’s local recordings and renders. This action cannot be undone.'
            : 'The clip moves to Removed clips and keeps its files on disk.'}
        </p>
        {deleteError && <p role="alert" className="text-sm text-rose-600">{deleteError}</p>}
        <div className="flex justify-end gap-3 text-sm font-semibold">
          <button type="button" autoFocus disabled={deleting} onClick={() => setDeleteTarget(null)} className="px-4 py-3">Cancel</button>
          <button type="button" disabled={deleting} onClick={confirmDelete}
            className="rounded-xl bg-rose-700 px-4 py-3 text-white disabled:opacity-50">
            {deleting ? 'Deleting…' : permanent ? 'Delete permanently' : 'Remove clip'}
          </button>
        </div>
      </dialog>, document.body,
    )}
    {(error||offline)&&<p role="alert" className="text-rose-600 text-sm">{error||'Cannot reach the live service. Retrying…'}</p>}
  </section>
}
