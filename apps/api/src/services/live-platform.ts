import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {existsSync} from 'node:fs';
import path from 'node:path';
import {LiveError,publicUrl} from './live';

export function platformPage(url:URL){
  const host=url.hostname.replace(/^(www|m|mobile)\./,'');
  const page=url.pathname.replace(/\/$/,'');
  if(host==='youtube.com'||host==='youtu.be'){
    const id=host==='youtu.be'?page.slice(1):page==='/watch'?url.searchParams.get('v'):page.match(/^\/(?:live|shorts|embed)\/([\w-]+)$/)?.[1];
    if(id&&/^[\w-]{11}$/.test(id))return {name:'YouTube',page:'https://www.youtube.com/watch?v='+id};
    if(host==='youtube.com'&&/^\/(?:@[\w.-]+|channel\/[\w-]+)(?:\/live)?$/.test(page))
      return {name:'YouTube',page:'https://www.youtube.com'+page.replace(/\/live$/,'')+'/live'};
    throw new LiveError('Paste a YouTube live video or channel link.');
  }
  if(host==='twitch.tv'||host==='kick.com'){
    const name=host==='twitch.tv'?'Twitch':'Kick';
    if(!/^\/[a-zA-Z0-9_-]{1,64}$/.test(page))throw new LiveError('Paste a '+name+' channel URL.');
    return {name,page:'https://'+(name==='Twitch'?'www.':'')+host+page};
  }
  return null;
}

export function selectStream(info:any,provider:string){
  if(info.live_status==='is_upcoming')throw new LiveError(provider+' broadcast has not started yet.');
  if(info.is_live!==true&&info.live_status!=='is_live')throw new LiveError(provider+' channel is offline or the video is not live.');
  const formats=(info.formats||[]).filter((f:any)=>/^m3u8/.test(f.protocol)&&f.url?.startsWith('https://')&&
    f.vcodec!=='none'&&f.acodec!=='none'&&!f.has_drm&&!/audio_only/.test(f.format_id));
  const best=formats.filter((f:any)=>f.height>=360&&f.height<=1080).pop()||formats.pop();
  if(!best)throw new LiveError(provider+' has no compatible combined HLS stream.');
  return publicUrl(best.url);
}

export async function resolvePlatform(source:NonNullable<ReturnType<typeof platformPage>>,signal:AbortSignal){
  const python=existsSync('/usr/local/bin/python3')?'/usr/local/bin/python3':'python3';
  try{
    const {stdout}=await promisify(execFile)(python,[path.resolve(__dirname,'../../bin/yt-dlp'),
      '--ignore-config','--no-playlist','--skip-download','--no-warnings','--js-runtimes','node:'+process.execPath,
      '--socket-timeout','10','--extractor-retries','1','--retries','1','--dump-single-json','--',source.page],
      {signal,timeout:45000,maxBuffer:12*1024*1024});
    return selectStream(JSON.parse(stdout),source.name);
  }catch(e:any){
    if(e instanceof LiveError)throw e;
    const reason=String(e.stderr||'');
    if(/offline|not live|not currently live|has ended|will begin|starts in/i.test(reason))
      throw new LiveError(source.name+' channel is offline or the broadcast has not started.');
    if(/login|sign in|403|subscriber|private|bot check/i.test(reason))
      throw new LiveError(source.name+' requires access or blocked the request. Use a public live broadcast.');
    throw new LiveError('Could not resolve this '+source.name+' stream. Check the link and try again.');
  }
}
