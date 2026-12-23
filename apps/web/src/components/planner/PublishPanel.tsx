import React,{useEffect,useState} from 'react';
import {usePlannerStore} from '../../store/usePlannerStore';
import {useAppStore} from '../../store/useAppStore';
import {PlatformIcon} from './platforms';
import {Composer} from './Composer';
import {AccountsDrawer} from './AccountsDrawer';

export function PublishPanel(){
  const {posts,loadPosts,openComposer,accounts,platforms,drawerOpen,setDrawerOpen,composer,loadAccounts,loadQuota,loadLibrary,loadAutolists}=usePlannerStore();
  const [state,setState]=useState('Loading accounts…');
  useEffect(()=>{
    let mounted=true;
    loadAccounts().then(()=>{if(mounted)setState('')}).catch(()=>{if(mounted)setState('Could not load accounts. Refresh to retry.')});
    void Promise.all([loadPosts(),loadQuota(),loadLibrary(),loadAutolists()]).catch(()=>{});
    return ()=>{mounted=false};
  },[]);
  return <>
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div><h1 className="text-2xl font-bold">Publish</h1>
      <p className="text-sm text-zinc-500 mt-1">Review a finished video, choose accounts and post now or schedule it.</p></div>
      <div className="flex flex-wrap gap-2 text-sm font-semibold">
        <button className="rounded-xl px-4 py-3 border" onClick={()=>useAppStore.getState().setActiveTab('calendar')}>View calendar</button>
        <a className="rounded-xl px-4 py-3 bg-[#5b3bb5] text-white" href="/settings/social-accounts">Manage accounts</a>
      </div>
    </div>
    {state?<p role="status">{state}</p>:<div className="grid gap-3 sm:grid-cols-3">
      {['youtube','tiktok','facebook'].map(id=>{
        const platform=platforms.find(p=>p.id===id);
        const live=accounts.filter(a=>a.platform===id&&a.mode==='live');
        const connected=live.filter(a=>a.status==='connected');
        const label=!platform?.liveConfigured?'API setup needed':connected.length?connected.map(a=>a.page||a.username).join(', '):live.length?'Reconnect account':'Connect account';
        return <button key={id} onClick={()=>setDrawerOpen(true)} className="flex items-center gap-3 text-left p-4 rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900">
          <PlatformIcon platform={id} size={32}/>
          <span className="min-w-0"><strong className="block text-sm">{id==='youtube'?'YouTube':id==='tiktok'?'TikTok':'Facebook Pages'}</strong>
          <span className="block text-xs mt-1 text-zinc-500 truncate">{label}</span></span>
        </button>
      })}
    </div>}
    {!state&&!accounts.some(a=>a.mode==='live'&&a.status==='connected')&&<p className="text-sm text-amber-700 dark:text-amber-300">No live accounts connected. You can prepare drafts. Sandbox posts stay in KlipForge.</p>}
    <div className="rounded-xl bg-zinc-100 dark:bg-zinc-900 p-4 text-sm space-y-2">
      <p>For manual posting, download the MP4 below and upload it in a new tab.</p>
      <div className="flex flex-wrap gap-4 font-semibold text-violet-700 dark:text-violet-300">
        <a href="https://studio.youtube.com/" target="_blank" rel="noopener noreferrer">YouTube Studio ↗</a>
        <a href="https://www.tiktok.com/tiktokstudio/upload" target="_blank" rel="noopener noreferrer">TikTok Studio ↗</a>
        <a href="https://business.facebook.com/" target="_blank" rel="noopener noreferrer">Meta Business Suite ↗</a>
      </div>
    </div>
    {!state&&posts.some(p=>p.status==='draft')&&<section className="space-y-2">
      <h2 className="font-semibold">Saved drafts</h2>
      {posts.filter(p=>p.status==='draft').map(post=><button key={post.id} onClick={()=>openComposer({post,fromPublish:true})} className="block w-full truncate text-left text-sm p-3 rounded-xl border">Resume · {post.title||post.caption||post.clipId||'Untitled post'}</button>)}
    </section>}
    {drawerOpen&&<AccountsDrawer/>}
    {composer?.fromPublish&&<Composer key={composer.clipId}/>}
  </>;
}
