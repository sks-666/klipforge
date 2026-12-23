import https from 'node:https';
import dns from 'node:dns/promises';
import ipaddr from 'ipaddr.js';
import { setTimeout as delay } from 'node:timers/promises';

export class LiveError extends Error {}
export function publicUrl(value:string, base?:URL) {
  let u:URL;
  try { u=new URL(value,base); } catch {throw new LiveError('Enter a valid HTTPS stream URL.')}
  if(u.protocol!=='https:'||u.port||u.username||u.password||u.href.length>8192)
    throw new LiveError('Use a public HTTPS stream on port 443.');
  return u;
}

// Pin each request to a checked public address, including redirects and child playlists.
export async function download(url:URL,signal:AbortSignal,limit:number,hops=0):Promise<{url:URL,data:Buffer}> {
  const {address}=await dns.lookup(url.hostname,{family:4});
  if(ipaddr.parse(address).range()!=='unicast'||address.startsWith('192.0.0.'))
    throw new LiveError('Private or reserved addresses are unavailable.');
  const res=await new Promise<import('http').IncomingMessage>((resolve,reject)=>{
    const request=https.get(url,{agent:false,family:4,signal:AbortSignal.any([signal,AbortSignal.timeout(15000)]),
      lookup:(_host,_opts,cb)=>cb(null,address,4)},resolve);
    request.on('error',reject);
  });
  if(res.statusCode!==200){
    res.destroy();
    if(res.statusCode && res.statusCode>=300 && res.statusCode<400 && res.headers.location && hops<4)
      return download(publicUrl(res.headers.location,url),signal,limit,hops+1);
    throw new LiveError('Unable to read the stream. Check the URL and access settings.');
  }
  const chunks:Buffer[]=[];
  let n=0;
  for await(const part of res){
    n+=part.length;
    if(n>limit)throw new LiveError('Stream exceeds the size limit. Choose a lower bitrate.');
    chunks.push(part);
  }
  return {url,data:Buffer.concat(chunks)};
}

export function playlist(data:Buffer,url:URL){
  const lines=data.toString().trim().split(/\r?\n/).map(l=>l.trim()).filter(Boolean);
  if(lines[0]!=='#EXTM3U')throw new LiveError('Use YouTube, Twitch, Kick or a direct HLS playlist (.m3u8).');
  const variants:{rate:number,url:URL}[]=[],parts:{id:number,duration:number,url:URL,reset:boolean}[]=[];
  let id=0,duration=0,reset=false;
  for(const [i,l] of lines.entries()){
    if(/^#EXT-X-(KEY:|MAP:|BYTERANGE:|MEDIA:.*TYPE=AUDIO)/.test(l))
      throw new LiveError('Choose unencrypted MPEG-TS HLS with audio and video together.');
    if(l.startsWith('#EXT-X-STREAM-INF:') && lines[i+1])
      variants.push({rate:Number(l.match(/BANDWIDTH=(\d+)/)?.[1]||0),url:publicUrl(lines[i+1],url)});
    if(l.startsWith('#EXT-X-MEDIA-SEQUENCE:'))id=Number(l.split(':')[1]);
    if(l==='#EXT-X-DISCONTINUITY')reset=true;
    if(l.startsWith('#EXTINF:'))duration=Number(l.slice(8).split(',')[0]);
    if(!l.startsWith('#') && duration){
      if(!(duration>=.1&&duration<=30&&Number.isSafeInteger(id)))throw new LiveError('Unsupported segment length or sequence.');
      parts.push({id:id++,duration,url:publicUrl(l,url),reset});
      duration=0;reset=false;
    }
  }
  variants.sort((a,b)=>a.rate-b.rate);
  return {variant:variants.filter(v=>v.rate<=6000000).pop()||variants[0],parts,ended:lines.includes('#EXT-X-ENDLIST')};
}

export class LiveBuffer {
  controller=new AbortController();
  segments:{duration:number,data:Buffer}[]=[];
  saving=false;
  mode='';
  reason='';lastClip='';
  count=0;
  notice='';
  sceneSeconds=0;
  onSegment?:(reset:boolean)=>void;
  onEnd?:()=>Promise<void>;
  cleanup?:()=>void;
  message='Connecting…';
  running=true;
  constructor(private read=download){}
  get seconds(){return this.segments.reduce((n,s)=>n+s.duration,0)}
  status(){return {sceneSeconds:Math.round(this.sceneSeconds),reason:this.reason,mode:this.mode,lastClip:this.lastClip,count:this.count,notice:this.notice,running:this.running,seconds:Math.min(60,Math.floor(this.seconds+0.001)),message:this.message,saving:this.saving}}
  stop(){this.controller.abort();this.cleanup?.();this.running=false;this.segments=[]}
  async run(url:URL,resolve?: (signal:AbortSignal)=>Promise<URL>){
    const {signal}=this.controller;
    const start=Date.now();
    let last=-1,updated=start,depth=0,errors=0;
    try{
      if(resolve){url=await resolve(signal);updated=Date.now()}
      while(!signal.aborted){
        if(Date.now()-start>4*3600000)throw new LiveError('Four-hour session complete.');
        if(Date.now()-updated>60000)throw new LiveError('Stream stopped updating.');
        try{
          const r=await this.read(url,signal,1024*1024);
          const manifest=playlist(r.data,r.url);
          if(manifest.variant){
            if(++depth>3)throw new LiveError('Too many nested playlists.');
            url=manifest.variant.url;continue;
          }
          const next=manifest.parts.filter(p=>p.id>last);
          for(const p of last<0?next.slice(-1):next.slice(-30)){
            const {data}=await this.read(p.url,signal,24*1024*1024);
            if(signal.aborted)return;
            if(data[0]!==71||data[188]!==71)throw new LiveError('Choose a stream with MPEG-TS segments.');
            const reset=p.reset||p.id!==last+1;
            if(reset)this.segments=[];
            this.segments.push({data,duration:p.duration});
            while(this.seconds-this.segments[0].duration>=60||this.segments.reduce((n,s)=>n+s.data.length,0)>96*1024*1024)this.segments.shift();
            last=p.id;updated=Date.now();
            this.message='Live';this.onSegment?.(reset);
          }
          errors=0;
          if(manifest.ended){this.message='Finishing stream…';await this.onEnd?.();this.message='Stream ended';break}
        }catch(e){
          if(e instanceof LiveError || ++errors>=4)throw e;
          this.message='Reconnecting…';
        }
        await delay(1500,undefined,{signal});
      }
    }catch(e){if(!signal.aborted)this.message=e instanceof LiveError?e.message:'Connection failed. Check the stream URL.'}
    finally{this.running=false;this.cleanup?.()}
  }
}
