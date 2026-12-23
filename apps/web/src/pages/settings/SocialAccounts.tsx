import React,{useEffect,useState} from 'react';
import {apiFetch} from '../../lib/api';
import {useAppStore} from '../../store/useAppStore';
import {usePlannerStore} from '../../store/usePlannerStore';
import {AccountsDrawer,connectAccount} from '../../components/planner/AccountsDrawer';
import {PlatformIcon} from '../../components/planner/platforms';

const providers=[
  {id:'youtube',name:'YouTube',portal:'https://console.cloud.google.com/apis/credentials',instructions:'Enable YouTube Data API v3. Create a Web application OAuth client with upload and read-only access.'},
  {id:'tiktok',name:'TikTok',portal:'https://developers.tiktok.com/apps/',instructions:'Enable Login Kit for Web and Content Posting API with Direct Post. Request user.info.basic and video.publish.'},
  {id:'facebook',name:'Facebook Pages',portal:'https://developers.facebook.com/',instructions:'Enable Facebook Login. Request pages_show_list, pages_read_engagement and pages_manage_posts.'}
] as const;
type Details={personal:boolean;ready:boolean;callback:string|null;configured:boolean;secure:boolean};
export function SocialAccounts(){
  const ws=useAppStore(s=>s.activeWorkspace?.id);
  const {accounts,loadAccounts,drawerOpen,setDrawerOpen}=usePlannerStore();
  const [setup,setSetup]=useState<Record<string,Details>>({});
  const [error,setError]=useState('');
  const [busy,setBusy]=useState('');
  async function refresh(){
    setError('');
    try{
      const [details]=await Promise.all([apiFetch<Record<string,Details>>('/api/v1/planner/setup'),loadAccounts()]);
      setSetup(details);
    }catch{setError('Could not check account setup. Try refreshing.')}
  }
  useEffect(()=>{setSetup({});void refresh()},[ws]);
  return <div className="space-y-4 min-w-0">
    <h2 className="text-xl font-bold">Social accounts</h2>
    <p className="text-sm text-zinc-500">Connect a channel for publishing. Signing in never posts a video.</p>
    {setup.youtube&&!setup.youtube.personal&&<div className="rounded-xl p-4 bg-amber-50 text-amber-900 text-sm">
      This workspace uses a shared demo login. Use a personal KlipForge workspace before connecting real accounts. Your existing projects stay in the demo workspace.
      <div className="flex gap-4 mt-2 font-semibold"><button onClick={()=>{useAppStore.getState().logout();location.assign("/register")}}>Sign out and register</button><button onClick={()=>{useAppStore.getState().logout();location.assign("/login")}}>Switch login</button></div>
    </div>}
    {providers.map(({id,name,portal,instructions})=>{
      const data=setup[id];
      const linked=accounts.filter(a=>a.platform===id&&a.mode==='live');
      const local=data?.callback?.startsWith('http://localhost');
      const needsMac=local&&!['localhost','127.0.0.1'].includes(location.hostname);
      const callback=data?.callback||'https://YOUR-DOMAIN/api/v1/planner/oauth/'+(id==='facebook'?'meta':id)+'/callback';
      return <section key={id} className="p-4 bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-2xl space-y-3">
        <div className="flex flex-wrap gap-3 items-center justify-between">
          <div className="flex items-center gap-3"><PlatformIcon platform={id} size={32}/><div>
            <h3 className="font-bold text-sm">{name}</h3>
            <p className="text-xs text-zinc-500">{!data?'Checking…':!data.configured?'App credentials needed':!data.callback?'HTTPS callback needed':!data.secure?'Server keys needed':!data.personal?'Personal workspace needed':needsMac?'Open on Mac':'Ready to connect'}</p>
          </div></div>
          <button className="rounded-xl px-4 py-2.5 text-sm bg-[#5b3bb5] text-white disabled:opacity-50" disabled={!data?.ready||!!busy||needsMac}
            onClick={async()=>{setBusy(id);setError('');try{await connectAccount(id,'live');await refresh()}catch(e){setError((e as Error).message)}finally{setBusy('')}}}>
            {busy===id?'Connecting…':'Connect '+name}
          </button>
        </div>
        {linked.map(a=><p className="text-sm" key={a.id}>{a.page||a.username} · {a.status}</p>)}
        <details className="text-sm">
          <summary className="font-semibold cursor-pointer py-1">Setup instructions</summary>
          <p className="my-2">{instructions}</p>
          <p>{local?'For Mac sign-in, open KlipForge at localhost on the Mac. For phone sign-in, configure HTTPS.':!data?.callback?'Replace YOUR-DOMAIN with the HTTPS callback host.':'Register this exact callback URL.'}</p>
          <code className="block break-all rounded-lg bg-zinc-100 dark:bg-zinc-800 p-3 text-xs my-2">{callback}</code>
          <a className="text-violet-600 font-semibold" href={portal} target="_blank" rel="noopener noreferrer">Open developer console ↗</a>
        </details>
      </section>
    })}
    <p className="text-sm text-zinc-500">Enter app credentials on your Mac using the KlipForge setup assistant. Keep secrets off the shared network.</p>
    <div className="flex gap-4 flex-wrap text-sm font-semibold">
      <button onClick={()=>void refresh()}>Refresh status</button>
      <button onClick={()=>setDrawerOpen(true)}>Manage connections</button>
      <a href="/workspace?tab=publish">Open Publish</a>
    </div>
    {error&&<p role="alert">{error}</p>}
    {drawerOpen&&<AccountsDrawer/>}
  </div>;
}
