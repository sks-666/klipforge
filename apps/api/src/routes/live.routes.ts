import {platformPage,resolvePlatform} from '../services/live-platform';
import type {FastifyInstance} from 'fastify';
import type {Project} from '@prisma/client';
import {z} from 'zod';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {requireRole} from '../middleware/auth';
import {prisma} from '../lib/prisma';
import {LiveBuffer,LiveError,publicUrl,download} from '../services/live';
import {listSavedLiveClips} from '../services/live-clips';
import {estimateProjectPurge,purgeProject,purgeProjects} from '../services/project-purge';
import {CLIPS_STORAGE_DIR,UPLOADS_STORAGE_DIR,isPipelineActive} from '../services/clipping.pipeline';

export function liveRoutes(app:FastifyInstance,read=download,resolve=resolvePlatform,isClipBusy: (id: string) => boolean = () => false){
  const sessions=new Map<string,LiveBuffer>();
  const auth={preHandler:[requireRole('editor')]};
  app.addHook('onClose',async()=>{for(const s of sessions.values())s.stop()});
  app.get('/api/v1/live',auth,async req=>sessions.get(req.user.workspaceId)?.status()||{running:false,seconds:0,message:''});
  app.get<{ Querystring: { includeRemoved?: string } }>('/api/v1/live/clips', auth, async req => ({
    clips: await listSavedLiveClips(req.user.workspaceId, req.query.includeRemoved === '1'),
  }));
  app.post<{ Params: { scope: string; action: string } }>('/api/v1/bulk-delete/:scope/:action', auth, async (req, reply) => {
    const { scope, action } = req.params;
    const body = z.object({ ids: z.array(z.string().min(1)).min(1) }).safeParse(req.body);
    if (!body.success || !['live', 'projects'].includes(scope) || !['preview', 'confirm'].includes(action)) {
      return reply.code(400).send({ errMsg: 'Choose at least one clip or project.' });
    }
    const { workspaceId } = req.user;
    const ids = new Set(body.data.ids);
    const liveClips = await listSavedLiveClips(workspaceId, true);
    const selectedLive = liveClips.filter(clip => ids.has(clip.id));
    const projectIds = scope === 'live' ? selectedLive.map(clip => clip.projectId) : [...ids];
    const projects: Project[] = await prisma.project.findMany({
      where: { workspace_id: workspaceId, id: { in: projectIds } },
    });
    const liveProjectIds = new Set(liveClips.map(clip => clip.projectId));
    if (projects.length !== ids.size || (scope === 'projects' && projects.some(project => liveProjectIds.has(project.id)))) {
      return reply.code(404).send({ errMsg: 'One or more selected items are unavailable. Refresh the list and select again.' });
    }
    const clips: { id: string }[] = await prisma.clip.findMany({ where: { project_id: { in: projectIds } } });
    if (scope === 'live' && clips.some(clip => !ids.has(clip.id))) {
      return reply.code(409).send({ errMsg: 'A selected live project contains additional clips. Remove it from the selection and try again.' });
    }
    if (projects.some(project => isPipelineActive(project.id)) || clips.some(clip => isClipBusy(clip.id))) {
      return reply.code(409).send({ errMsg: 'Wait for the selected items to finish processing before deleting them.' });
    }
    if (action === 'preview') return estimateProjectPurge(projects);

    try {
      const result = await purgeProjects(projects);
      const session = sessions.get(workspaceId);
      if (session && clips.some(clip => clip.id === session.lastClip)) session.lastClip = '';
      return { ...result, deleted: ids.size };
    } catch (error) {
      req.log.error(error, 'Bulk deletion failed');
      return reply.code(500).send({ errMsg: 'Could not complete the deletion. Some files may already be removed. Review the updated estimate before retrying.' });
    }
  });
  app.delete<{ Params: { clipId: string }; Querystring: { files?: string } }>('/api/v1/live/clips/:clipId', auth, async (req, reply) => {
    const { workspaceId } = req.user;
    const permanent = req.query.files === '1';
    const clip = (await listSavedLiveClips(workspaceId, permanent)).find(saved => saved.id === req.params.clipId);
    if (!clip) return reply.code(404).send({ errMsg: 'Saved live clip not found.' });
    if (isPipelineActive(clip.projectId) || isClipBusy(clip.id)) {
      return reply.code(409).send({ errMsg: 'Wait for this clip to finish processing before deleting it.' });
    }
    const otherClip = await prisma.clip.findFirst({
      where: { project_id: clip.projectId, id: { not: clip.id } },
    });
    if (otherClip) {
      return reply.code(409).send({ errMsg: 'This project contains additional clips and cannot be deleted here.' });
    }

    let cleanup;
    if (permanent) {
      const project = await prisma.project.findFirst({ where: { id: clip.projectId, workspace_id: workspaceId } });
      if (!project) return reply.code(404).send({ errMsg: 'Saved live clip not found.' });
      try {
        cleanup = await purgeProject(project);
      } catch (error) {
        req.log.error(error, 'Live clip cleanup failed');
        return reply.code(500).send({ errMsg: 'Could not remove all media files. Retry permanent deletion.' });
      }
    } else {
      await prisma.project.updateMany({
        where: { id: clip.projectId, workspace_id: workspaceId, deleted_at: null },
        data: { deleted_at: new Date() },
      });
    }
    const session = sessions.get(workspaceId);
    if (session?.lastClip === clip.id) session.lastClip = '';
    return { ok: true, ...cleanup };
  });
  app.post('/api/v1/live/start',auth,async(req,reply)=>{
    const ws=req.user.workspaceId;
    const url=(req.body as {url?:string})?.url;
    if(typeof url!=='string')return reply.code(400).send({errMsg:'Enter a playlist URL.'});
    if(sessions.has(ws))return reply.code(409).send({errMsg:'Stop the existing session first.'});
    try{
      const source=publicUrl(url);
      const page=platformPage(source);
      const session=new LiveBuffer(read);
      const parsed=z.object({fight:z.boolean(),funny:z.boolean(),text:z.string().trim().max(80)}).safeParse((req.body as any).filters||{fight:false,funny:false,text:''});
      if(!parsed.success)return reply.code(400).send({errMsg:'Invalid moment filters.'});
      const filters=parsed.data;
      session.mode=[filters.fight?'Intense fights':'',filters.funny?'Funny moments':'',filters.text].filter(Boolean).join(' · ');
      const userId=req.user.userId;
      if(session.mode){
        // Process in stream time, independently of detector and encoder latency.
        const signal=session.controller.signal;
        type Part=LiveBuffer['segments'][number];
        let history:Part[]=[], pending=0, quiet=0, backlog=0, stopped=false;
        let scene:{dir:string,file:string,label:string,duration:number}|undefined;
        let chain=Promise.resolve();
        const discard=async()=>{
          if(scene)await fs.rm(scene.dir,{recursive:true,force:true}).catch(()=>{});
          scene=undefined;session.sceneSeconds=quiet=0;
        };
        const finish=async()=>{
          if(!scene||signal.aborted||stopped)return;
          const {label,file,duration}=scene;
          const saved=await save(session,ws,userId,duration,label,[],file);
          if(saved){
            session.lastClip=saved.clipId;session.reason=label;session.count++;
          }else session.notice='Could not save this scene.';
          await discard();
          history=[];
        };
        const analyze=async()=>{
          if(!pending||signal.aborted||stopped)return;
          let i=history.length,span=0;
          while(i>0&&span<Math.max(8,pending))span+=history[--i].duration;
          const input=Buffer.concat(history.slice(i).map(s=>s.data));
          const label=await new Promise<string|null>((resolve,reject)=>{
            const proc=execFile('/usr/bin/python3',[path.resolve(__dirname,'../../scripts/live_moments.py'),'/usr/local/bin/ffmpeg',
              JSON.stringify({...filters,following:scene?.label})],{timeout:45000,signal},(err,out)=>{
              if(err)return reject(err);
              try{resolve(JSON.parse(out))}catch(e){reject(e)}
            });
            proc.stdin?.on('error',()=>{});
            proc.stdin?.end(input);
          });
          if(signal.aborted||stopped)return;
          if(label){
            quiet=0;
            if(!scene){
              const dir=await fs.mkdtemp(path.join(os.tmpdir(),'kf-scene-'));
              scene={dir,file:path.join(dir,'scene.ts'),label,duration:0};
              for(const part of history){
                await fs.appendFile(scene.file,part.data);
                scene.duration+=part.duration;
              }
              session.sceneSeconds=scene.duration;
            }
          }else if(scene){
            quiet+=pending;
            // Require two independent negative checks before closing a scene.
            if(quiet>=8 && quiet>pending)await finish();
          }
          pending=0;
        };
        async function consume(part:Part,reset:boolean){
          if(reset){await discard();history=[];pending=0}
          history.push(part);
          while(history.length>1&&history.slice(1).reduce((sum,p)=>sum+p.duration,0)>=14)history.shift();
          if(scene){
            await fs.appendFile(scene.file,part.data);
            scene.duration+=part.duration;
            session.sceneSeconds=scene.duration;
          }
          pending+=part.duration;
          if(pending>=4)await analyze();
        }
        session.onSegment=(reset)=>{
          const part=session.segments[session.segments.length-1];
          backlog+=part.data.length;
          if(backlog>192*1024*1024){
            session.notice='Analysis fell behind. Incomplete scene discarded.';
            stopped=true;session.controller.abort();return;
          }
          chain=chain.then(async()=>{
            if(!signal.aborted&&!stopped)await consume(part,reset);
          }).catch(async()=>{
            await discard();history=[];pending=0;
            if(!signal.aborted)session.notice='Analysis failed. Incomplete scene discarded.';
          }).finally(()=>{backlog-=part.data.length});
        };
        session.onEnd=async()=>{await chain;await analyze();await finish()};
        session.cleanup=()=>{stopped=true;void chain.then(discard)};
      }
      if(page)session.message='Connecting to '+page.name+'…';
      sessions.set(ws,session);
      void session.run(source,page?signal=>resolve(page,signal):undefined).finally(()=>{
        setTimeout(()=>{if(sessions.get(ws)===session){session.stop();sessions.delete(ws)}},600000).unref();
      });
      return session.status();
    }catch(e){return reply.code(400).send({errMsg:e instanceof LiveError?e.message:'Use a public HTTPS stream URL.'})}
  });
  app.post('/api/v1/live/stop',auth,async req=>{
    const ws=req.user.workspaceId;
    sessions.get(ws)?.stop();sessions.delete(ws);
    return {running:false,seconds:0,message:''};
  });
  app.post('/api/v1/live/clip',auth,async(req,reply)=>{
    const ws=req.user.workspaceId;
    const session=sessions.get(ws);
    const seconds=(req.body as {seconds?:number})?.seconds||0;
    if(!session||session.saving||![15,30,60].includes(seconds)||session.status().seconds<seconds)
      return reply.code(409).send({errMsg:'Wait for more footage or for the current save to finish.'});
    if(session.mode)return reply.code(409).send({errMsg:'Automatic mode saves matches only.'});
    const result=await save(session,ws,req.user.userId,seconds,'Live',session.segments.slice());
    return result||reply.code(422).send({errMsg:'Could not save a complete clip. Try again after the next segment.'});
  });
  async function save(session:LiveBuffer,ws:string,userId:string,seconds:number,label:string,segments:LiveBuffer['segments'],sceneFile?:string){
    session.saving=true;
    const id='clip_'+randomUUID().replace(/-/g,'');
    const name=id+'.mp4';
    const source=path.join(UPLOADS_STORAGE_DIR,name);
    const preview=path.join(CLIPS_STORAGE_DIR,name);
    let dir='';
    try{
      // Snapshot only the suffix needed for this clip, keeping a full leading GOP.
      let first=segments.length,span=0;
      while(first>0 && span<seconds-0.001)span+=segments[--first].duration;
      const bytes=Buffer.concat(segments.slice(first).map(s=>s.data));
      const offset=sceneFile?0:Math.max(0,span-seconds);
      dir=await fs.mkdtemp(path.join(os.tmpdir(),'kf-live-'));
      const file=sceneFile||path.join(dir,'buffer.ts');
      if(!sceneFile)await fs.writeFile(file,bytes);
      const run=promisify(execFile);
      const bin=async(name:string)=>fs.access('/usr/local/bin/'+name).then(()=>'/usr/local/bin/'+name,()=>name);
      const ff=await bin('ffmpeg'),probe=await bin('ffprobe');
      async function render(copy:boolean){
        const codec=copy?['-c','copy']:['-vf','scale=-2:trunc(max(360\\,ih)/2)*2','-c:v','libx264','-preset','ultrafast','-crf','20','-threads','3','-pix_fmt','yuv420p','-c:a','aac','-b:a','160k'];
        await run(ff,['-y','-nostdin','-v','error','-protocol_whitelist','file','-f','mpegts','-i',file,
          ...(copy?[]:['-ss',String(offset)]),'-t',String(seconds),'-map','0:v:0','-map','0:a:0?',...codec,'-movflags','+faststart',source],{timeout:240000});
        const {stdout}=await run(probe,['-v','error','-show_entries','stream=codec_type,codec_name,width,height,duration','-of','json',source]);
        const tracks=JSON.parse(stdout).streams;
        const video=tracks.find((s:any)=>s.codec_type==='video');
        const audio=tracks.find((s:any)=>s.codec_type==='audio');
        if(!video||video.codec_name!=='h264'||video.height<360||(audio&&audio.codec_name!=='aac')||
          !Number.isFinite(Number(video.duration))||Math.abs(Number(video.duration)-seconds)>(copy ? 0.06 : 0.5))
          throw Error('Incomplete or incompatible video');
        return video;
      }
      // An aligned segment can be remuxed without losing quality.
      const video=offset<.001?await render(true).catch(()=>render(false)):await render(false);
      const ms=Math.round(Number(video.duration)*1000);
      await fs.copyFile(source,preview);
      const title=label+' · '+Math.round(seconds)+'s · '+new Date().toLocaleString();
      const project=await prisma.project.create({data:{name:title,workspace_id:ws,created_by:userId,status:'done',
        source_url:'/media/uploads/'+name,source_type:1,lang:'auto',options_json:{},expires_at:null}});
      await prisma.clip.create({data:{id,project_id:project.id,title,kind:'manual',start_ms:0,end_ms:ms,
          version:1,viral_score:0,topics_json:[],transcript_text:'',edit_doc_json:{},
          ratio:video.width>video.height?'16:9':video.width===video.height?'1:1':'9:16'}});
      return {clipId:id,projectId:project.id};
    }catch{
      await Promise.all([source,preview].map(f=>fs.rm(f,{force:true}).catch(()=>{})));
      return null;
    }finally{
      session.saving=false;
      if(dir)await fs.rm(dir,{recursive:true,force:true}).catch(()=>{});
    }
  }
}
