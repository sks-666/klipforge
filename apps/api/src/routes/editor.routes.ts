import {automaticMeme} from '../services/auto-meme';
import {gameMeme, memeOptions} from '../services/game-memes';
import { liveRoutes } from "./live.routes";
import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { z } from 'zod';
import { prisma } from '../lib/prisma';
import { requireAuth, requireRole } from '../middleware/auth';
import {
  CLIPS_STORAGE_DIR,
  UPLOADS_STORAGE_DIR,
  captionsForSegment,
  cleanClipPath,
  localUploadPathForSource,
  renderClipWithFfmpeg,
  resolveRemoteHdStreams,
  PYTHON_BIN,
  NODE_BIN,
  YTDLP_SCRIPT,
} from '../services/clipping.pipeline';
import { CaptionCue } from '../services/captions.service';
import { recordClipExport } from '../services/exports.service';
import {
  Timeline,
  defaultTimeline,
  memeItTimeline,
  memeItFightTimeline,
  renderTimeline,
  timelineDuration,
  segmentDuration,
  timelineSchema,
} from '../services/timeline.service';
import {
  ALLOWED_VAULT_EXT,
  VAULT_CATEGORIES,
  VaultCategory,
  addVaultFile,
  createCutout,
  deleteVaultItem,
  ensureStarterPack,
  mimeFor,
  readVault,
  updateVaultItem,
  vaultDir,
  vaultMediaRefs,
} from '../services/vault.service';

const execFileAsync = promisify(execFile);
const FFPROBE_BIN = fs.existsSync('/usr/local/bin/ffprobe') ? '/usr/local/bin/ffprobe' : 'ffprobe';
const FFMPEG_BIN = fs.existsSync('/usr/local/bin/ffmpeg') ? '/usr/local/bin/ffmpeg' : 'ffmpeg';
const MAX_UPLOAD = 300 * 1024 * 1024;

// ---- helpers ------------------------------------------------------------------------------------
async function findOwnedClip(clipId: string, workspaceId: string) {
  const clip = await prisma.clip.findFirst({ where: { id: clipId }, include: { project: true } });
  if (!clip || !clip.project || clip.project.workspace_id !== workspaceId || clip.project.deleted_at) return null;
  return clip;
}

function projectSourcePath(project: { id: string; source_url?: string | null }): string | null {
  const direct = path.join(UPLOADS_STORAGE_DIR, `${project.id}.mp4`);
  if (fs.existsSync(direct)) return direct;
  return localUploadPathForSource(project.source_url || null);
}

const sourceProbeCache = new Map<string, { width: number; height: number; hasAudio: boolean; durationSec: number }>();
async function probeSource(file: string) {
  const cached = sourceProbeCache.get(file);
  if (cached) return cached;
  const { stdout } = await execFileAsync(
    FFPROBE_BIN,
    ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file],
    { timeout: 30000, maxBuffer: 4 * 1024 * 1024 }
  );
  const j = JSON.parse(stdout);
  const v = (j.streams || []).find((s: any) => s.codec_type === 'video');
  const info = {
    width: Number(v?.width || 1280),
    height: Number(v?.height || 720),
    hasAudio: (j.streams || []).some((s: any) => s.codec_type === 'audio'),
    durationSec: Number(j.format?.duration || 0),
  };
  sourceProbeCache.set(file, info);
  return info;
}

interface ResolvedSource {
  path: string;
  /** source seconds at the start of this file (clip-range downloads start before the clip) */
  offset: number;
  url: string;
  width: number;
  height: number;
  hasAudio: boolean;
  durationSec: number;
}
const clipSourceJobs = new Map<string, Promise<ResolvedSource | null>>();
/** last download failure per clip (so the editor can show it and offer a retry) */
const clipSourceFailures = new Map<string, { at: number; error: string }>();

/** Where a clip's HD source stands, without waiting: starts the download in the background if needed. */
async function clipSourceStatus(clip: any): Promise<
  { status: 'ready'; source: ResolvedSource } | { status: 'downloading' } | { status: 'failed'; error: string } | { status: 'none' }
> {
  const local = projectSourcePath(clip.project);
  const cached = path.join(CLIPS_STORAGE_DIR, `${clip.id}.src.mp4`);
  const quick = Boolean(local) || (fs.existsSync(cached) && fs.existsSync(`${cached}.json`));
  if (quick) {
    const src = await resolveClipSource(clip);
    if (src) return { status: 'ready', source: src };
  }
  if (!String(clip.project?.source_url || '').startsWith('http')) return { status: 'none' };
  if (clipSourceJobs.has(clip.id)) return { status: 'downloading' };
  const failed = clipSourceFailures.get(clip.id);
  if (failed) return { status: 'failed', error: failed.error };
  resolveClipSource(clip).catch(() => {});
  return { status: 'downloading' };
}

/**
 * HD source for editing a clip: the project's local video when it covers the clip in >= 360p,
 * otherwise a cached 720p download of the clip's range (+-10 s) from the original stream.
 */
async function resolveClipSource(clip: any): Promise<ResolvedSource | null> {
  const local = projectSourcePath(clip.project);
  if (local) {
    const info = await probeSource(local);
    if (info.height >= 360 && info.durationSec + 0.5 >= clip.end_ms / 1000) {
      return { path: local, offset: 0, url: `/media/source/${clip.project_id}`, ...info };
    }
  }
  const file = path.join(CLIPS_STORAGE_DIR, `${clip.id}.src.mp4`);
  const metaFile = `${file}.json`;
  if (fs.existsSync(file) && fs.existsSync(metaFile)) {
    const { offset } = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
    return { path: file, offset, url: `/media/clip-source/${clip.id}`, ...(await probeSource(file)) };
  }
  const running = clipSourceJobs.get(clip.id);
  if (running) return running;
  // up to 3 attempts: YouTube interrupts some range downloads intermittently
  const job = (async () => {
    for (let attempt = 1; attempt <= 3; attempt++) {
      const got = await downloadClipSource(clip, file, metaFile);
      if (got) {
        clipSourceFailures.delete(clip.id);
        return got;
      }
      if (attempt < 3) await new Promise((r) => setTimeout(r, 3000 * attempt));
    }
    clipSourceFailures.set(clip.id, { at: Date.now(), error: 'Couldn’t download the HD video from the source site (it may be rate-limiting). Try again in a minute.' });
    return null;
  })().finally(() => clipSourceJobs.delete(clip.id));
  clipSourceJobs.set(clip.id, job);
  return job;
}

async function downloadClipSource(clip: any, file: string, metaFile: string): Promise<ResolvedSource | null> {
  {
    const offset = Math.max(0, clip.start_ms / 1000 - 10);
    const dur = (clip.end_ms - clip.start_ms) / 1000 + 20;
    const sourceUrl = clip.project?.source_url;
    if (!sourceUrl || !String(sourceUrl).startsWith('http')) return null;

    // 1) yt-dlp downloads the range itself (sends the headers YouTube requires; raw ffmpeg gets 403)
    if (fs.existsSync(YTDLP_SCRIPT)) {
      const rawBase = `${file}.${process.pid}.raw`;
      const tmp = `${file}.${process.pid}.part.mp4`;
      try {
        await execFileAsync(
          PYTHON_BIN,
          [
            YTDLP_SCRIPT, '--js-runtimes', `node:${NODE_BIN}`, '--no-playlist', '--no-warnings', '--no-part',
            '-f', '136+140/bestvideo[height<=720][ext=mp4]+bestaudio[ext=m4a]/bestvideo[height<=720]+bestaudio/best[height<=720]/best',
            '--download-sections', `*${offset.toFixed(2)}-${(offset + dur).toFixed(2)}`,
            '--force-keyframes-at-cuts', '--merge-output-format', 'mp4', '--ffmpeg-location', FFMPEG_BIN,
            '-o', `${rawBase}.%(ext)s`, sourceUrl,
          ],
          { timeout: 600000, maxBuffer: 20 * 1024 * 1024 }
        );
        const raw = fs.readdirSync(path.dirname(file)).map((f) => path.join(path.dirname(file), f)).find((f) => f.startsWith(rawBase));
        if (raw) {
          await execFileAsync(
            FFMPEG_BIN,
            ['-y', '-hide_banner', '-loglevel', 'error', '-i', raw, '-vf', "scale=-2:'min(720,ih)'", '-c:v', 'libx264', '-preset', 'veryfast',
              '-crf', '20', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart', tmp],
            { timeout: 300000, maxBuffer: 10 * 1024 * 1024 }
          );
          fs.unlinkSync(raw);
          fs.renameSync(tmp, file);
          fs.writeFileSync(metaFile, JSON.stringify({ offset }));
          sourceProbeCache.delete(file);
          return { path: file, offset, url: `/media/clip-source/${clip.id}`, ...(await probeSource(file)) };
        }
      } catch (err: any) {
        console.warn('Clip source (yt-dlp) notice:', String(err?.stderr || err?.message || '').slice(-600));
      } finally {
        for (const f of fs.readdirSync(path.dirname(file))) {
          const full = path.join(path.dirname(file), f);
          if (full.startsWith(rawBase) || full === tmp) fs.rmSync(full, { force: true });
        }
      }
    }

    // 2) fallback: read the media streams directly (works for sites that don't block it)
    const streams = await resolveRemoteHdStreams(sourceUrl);
    if (!streams?.videoUrl) return null;
    const net = ['-reconnect', '1', '-reconnect_streamed', '1', '-rw_timeout', '15000000', '-ss', offset.toFixed(2), '-t', dur.toFixed(2)];
    const tmp = `${file}.${process.pid}.part.mp4`;
    try {
      await execFileAsync(
        FFMPEG_BIN,
        [
          '-y', '-hide_banner', '-loglevel', 'error',
          ...net, '-i', streams.videoUrl,
          ...(streams.audioUrl ? [...net, '-i', streams.audioUrl] : []),
          '-map', '0:v:0', '-map', streams.audioUrl ? '1:a:0' : '0:a:0?',
          '-vf', "scale=-2:'min(720,ih)'", '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p',
          '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart', tmp,
        ],
        { timeout: 300000, maxBuffer: 10 * 1024 * 1024 }
      );
      fs.renameSync(tmp, file);
      fs.writeFileSync(metaFile, JSON.stringify({ offset }));
    } catch (err: any) {
      console.warn('Clip source download notice:', err?.message);
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      return null;
    }
    sourceProbeCache.delete(file);
    return { path: file, offset, url: `/media/clip-source/${clip.id}`, ...(await probeSource(file)) };
  }
}

/** Source-relative timeline for rendering from a file that starts at `offset`. */
function shiftForSource(tl: Timeline, offset: number): Timeline {
  if (!offset) return tl;
  return {
    ...tl,
    base: tl.base.map((s) =>
      s.kind === 'source' || (s.kind === 'freeze' && (s.freezeOf || 'source') === 'source')
        ? { ...s, srcIn: s.srcIn - offset, srcOut: s.srcOut - offset }
        : s
    ),
  };
}

/** Gunfight peak: the 0.6 s window with the most 950-3800 Hz (gunfire band) energy. Seconds into the clip. */
async function findFightPeak(src: ResolvedSource, clip: any): Promise<number> {
  const dur = (clip.end_ms - clip.start_ms) / 1000;
  try {
    const { stdout } = await execFileAsync(
      FFMPEG_BIN,
      [
        '-hide_banner', '-ss', (clip.start_ms / 1000 - src.offset).toFixed(2), '-t', dur.toFixed(2), '-i', src.path, '-vn',
        '-af', 'highpass=f=950,lowpass=f=3800,aresample=48000,asetnsamples=n=4800:p=0,astats=metadata=1:reset=1,ametadata=print:key=lavfi.astats.Overall.Peak_level:file=-',
        '-f', 'null', '-',
      ],
      { timeout: 60000, maxBuffer: 20 * 1024 * 1024 }
    );
    const vals = [...stdout.matchAll(/Peak_level=(-?[\d.]+|-inf)/g)].map((m) => (m[1] === '-inf' ? -90 : Number(m[1])));
    if (vals.length < 10) return dur * 0.6;
    let best = -1;
    let bestI = Math.round(dur * 6);
    for (let i = 0; i + 6 <= vals.length; i++) {
      const center = (i + 3) / 10;
      if (center < 2.8 || center > dur - 1.4) continue;
      const score = vals.slice(i, i + 6).reduce((a, v) => a + Math.max(0, v + 45), 0);
      if (score > best) {
        best = score;
        let k = i;
        for (let j = i; j < i + 6; j++) if (vals[j] > vals[k]) k = j;
        bestI = k;
      }
    }
    return bestI / 10;
  } catch {
    return dur * 0.6;
  }
}

const FIGHT_HINT = /fight|gun|kill|elim|combat|battle|clutch|snip|shoot|fortnite|warzone|apex|valorant|cod\b|pubg/i;

function clipCaptions(clip: any): CaptionCue[] {
  const doc = (clip.edit_doc_json || {}) as any;
  if (doc.captionsEdited && Array.isArray(doc.captions)) return doc.captions;
  return captionsForSegment(
    { startMs: clip.start_ms, endMs: clip.end_ms, goal: doc.goal },
    { ...((clip.project?.options_json || {}) as any), ...doc }
  );
}

/** Streams a file with HTTP Range support (video scrubbing). */
export function sendFileWithRange(req: FastifyRequest, reply: FastifyReply, filePath: string, mime: string) {
  const stat = fs.statSync(filePath);
  const range = req.headers.range;
  reply.header('Accept-Ranges', 'bytes');
  reply.header('Cache-Control', 'private, max-age=3600');
  if (range) {
    const [a, b] = range.replace(/bytes=/, '').split('-');
    const start = Math.min(stat.size - 1, Math.max(0, parseInt(a, 10) || 0));
    const end = b ? Math.min(stat.size - 1, parseInt(b, 10)) : stat.size - 1;
    reply.raw.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${stat.size}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': Math.max(1, end - start + 1),
      'Content-Type': mime,
    });
    reply.hijack();
    fs.createReadStream(filePath, { start, end }).pipe(reply.raw);
    return;
  }
  reply.header('Content-Type', mime);
  reply.header('Content-Length', stat.size);
  return reply.send(fs.createReadStream(filePath));
}

// ---- export jobs (in-memory) ---------------------------------------------------------------------
interface ExportJob {
  id: string;
  clipId: string;
  workspaceId: string;
  status: 'queued' | 'rendering' | 'done' | 'failed';
  progress: number;
  error?: string;
  videoUrl?: string;
  startedAt: number;
}
const jobs = new Map<string, ExportJob>();
const activeJobByClip = new Map<string, string>();

/** Exports run one at a time (each is a heavy 1080x1920/60 fps render). */
let exportChain: Promise<void> = Promise.resolve();

function queueExport(clip: any, tl: Timeline, workspaceId: string): ExportJob {
  const job: ExportJob = {
    id: `job_${crypto.randomBytes(6).toString('hex')}`,
    clipId: clip.id,
    workspaceId,
    status: 'queued',
    progress: 0,
    startedAt: Date.now(),
  };
  jobs.set(job.id, job);
  activeJobByClip.set(clip.id, job.id);
  exportChain = exportChain.then(async () => {
    job.status = 'rendering';
    job.startedAt = Date.now();
    try {
      const resolved = await resolveClipSource(clip);
      const source = resolved ? { path: resolved.path, width: resolved.width, height: resolved.height, hasAudio: resolved.hasAudio } : null;
      const ids = [...tl.base.map((s) => s.assetId), ...tl.overlays.map((o) => o.assetId), ...tl.audio.map((a) => a.assetId)].filter(
        Boolean
      ) as string[];
      const mp4Path = path.join(CLIPS_STORAGE_DIR, `${clip.id}.mp4`);
      const { durationSec } = await renderTimeline({
        timeline: shiftForSource(tl, resolved?.offset || 0),
        source,
        assets: vaultMediaRefs(workspaceId, ids),
        outPath: mp4Path,
        cleanOutPath: cleanClipPath(clip.id),
        onProgress: (p) => {
          job.progress = p;
        },
      });
      await execFileAsync(
        FFMPEG_BIN,
        ['-y', '-ss', String(Math.min(durationSec * 0.4, durationSec - 0.2)), '-i', mp4Path, '-frames:v', '1', '-q:v', '2', path.join(CLIPS_STORAGE_DIR, `${clip.id}.jpg`)],
        { timeout: 20000 }
      ).catch(() => {});
      const current = await prisma.clip.findFirst({ where: { id: clip.id } });
      const updated = await prisma.clip.update({
        where: { id: clip.id },
        data: { stale: false, ratio: ({'0.5625':'9:16','1':'1:1','0.8':'4:5'} as Record<string,string>)[String(tl.width/tl.height)] || (tl.width/tl.height>2?'2.39:1':'16:9'), edit_doc_json: { ...((current?.edit_doc_json || {}) as any), timelineDuration: durationSec } },
      });
      // Record it so the video appears in the Exported tab.
      await recordClipExport({
        clipId: clip.id,
        workspaceId,
        res: Math.max(tl.width,tl.height)>=3840?'4k':Math.max(tl.width,tl.height)===1280?'720p':'1080p',
        durationMs: Math.round(durationSec * 1000),
      }).catch((e) => console.error('Failed to record export:', e?.message));
      job.status = 'done';
      job.progress = 1;
      job.videoUrl = `/media/clips/${clip.id}.mp4?v=${new Date(updated.updated_at).getTime()}`;
    } catch (err: any) {
      console.error('Timeline export error:', err?.message, String(err?.stderr || '').slice(-1500));
      job.status = 'failed';
      job.error = 'Export failed — check the timeline and try again';
    }
  });
  return job;
}

/** Fresh auto-edit of a goal or gunfight clip from its generated (unedited) state. */
async function memeItFor(clip: any, workspaceId: string, options?: z.infer<typeof memeOptions>): Promise<Timeline | { error: string } | null> {
  if (options?.format === 'auto') {
    try {
      const source = await resolveClipSource(clip);
      if (!source) return { error: 'The original recording is unavailable.' };
      return await automaticMeme(clip, source, workspaceId, FFMPEG_BIN);
    } catch (error) {
      console.error('Meme analysis failed', error);
      return { error: 'Could not analyze this recording. Try another clip or use a manual format.' };
    }
  }
  if (options && options.format !== 'classic') {
    return gameMeme(clip.start_ms / 1000, clip.end_ms / 1000, options);
  }
  const doc = (clip.edit_doc_json || {}) as any;
  const vault = readVault(workspaceId);
  const findAsset = (name: string) => {
    const it = vault.find((v) => v.starter && v.name.toLowerCase().includes(name.toLowerCase()));
    return it ? { id: it.id, durationSec: it.durationSec } : null;
  };
  if (!doc.goal) {
    const kw = `${(clip.project?.options_json as any)?.keywords || ''} ${clip.title || ''} ${clip.project?.name || ''}`;
    if (!FIGHT_HINT.test(kw)) return null;
    const src = await resolveClipSource(clip);
    if (!src) return { error: 'Couldn’t download the HD video for this clip from its source site — try again in a minute.' };
    let peak = typeof doc.fightPeak === 'number' ? doc.fightPeak : typeof doc.peakSec === 'number' ? doc.peakSec - clip.start_ms / 1000 : null;
    if (peak === null) {
      peak = await findFightPeak(src, clip);
      await prisma.clip.update({ where: { id: clip.id }, data: { edit_doc_json: { ...doc, fightPeak: peak } } });
    }
    const seed = parseInt(String(clip.id).replace(/\D/g, '').slice(-6) || '7', 10);
    const base = defaultTimeline({ srcIn: clip.start_ms / 1000, srcOut: clip.end_ms / 1000, captions: [] });
    return memeItFightTimeline(base, peak, seed, findAsset);
  }
  const find = findAsset;
  const generated = captionsForSegment(
    { startMs: clip.start_ms, endMs: clip.end_ms, goal: doc.goal },
    { ...((clip.project?.options_json || {}) as any), ...doc }
  );
  const base = defaultTimeline({ srcIn: clip.start_ms / 1000, srcOut: clip.end_ms / 1000, captions: generated });
  return memeItTimeline(base, doc.goal, find);
}

export async function editorRoutes(app: FastifyInstance) {
  liveRoutes(app, undefined, undefined, clipId => {
    const jobId = activeJobByClip.get(clipId);
    const status = jobId ? jobs.get(jobId)?.status : undefined;
    return clipSourceJobs.has(clipId) || status === 'queued' || status === 'rendering';
  });
  app.addContentTypeParser(
    'application/octet-stream',
    { parseAs: 'buffer', bodyLimit: MAX_UPLOAD },
    (_req, body, done) => done(null, body)
  );

  // Camera frames are staged in an editor-owned directory, never at a client-provided path.
  const rawFolder=(ws:string,id:string)=>path.join(vaultDir(ws),'raw-imports',id);
  app.post('/api/v1/clips/:clipId/detect-banner',{preHandler:[requireRole('editor')]},async(req,reply)=>{
    const clip=await findOwnedClip((req.params as {clipId:string}).clipId,req.user.workspaceId);
    if(!clip||clip.project.deleted_at)return reply.code(404).send({errMsg:'Clip unavailable'});
    const src=await resolveClipSource(clip);
    if(!src)return reply.code(409).send({errMsg:'Wait for source video to load.'});
    const start=Math.max(0,clip.start_ms/1000-src.offset);
    const length=Math.min(12,(clip.end_ms-clip.start_ms)/1000,src.durationSec-start);
    if(length<.5)return {repair:null};
    try{
      const {stdout}=await execFileAsync(process.env.KLIPFORGE_RAW_PYTHON||'/usr/bin/python3',
        [path.resolve(__dirname,'../../scripts/detect_banner.py'),src.path,FFMPEG_BIN,String(start),String(length)],{timeout:60000});
      return {repair:JSON.parse(stdout)};
    }catch{return reply.code(500).send({errMsg:'Could not scan the video for a banner.'});}
  });

  const repairJobs=new Map<string,{id:string;status:string;itemId?:string;error?:string}>();
  app.post('/api/v1/clips/:clipId/ai-repair',{preHandler:[requireRole('editor')]},async(req,reply)=>{
    const ws=req.user.workspaceId;
    const clip=await findOwnedClip((req.params as {clipId:string}).clipId,ws);
    if(!clip||clip.project.deleted_at)return reply.code(404).send({errMsg:'Clip unavailable'});
    const range=z.object({start:z.number().nonnegative().finite(),end:z.number().positive().finite()})
      .refine(v=>v.end>v.start).safeParse(req.body);
    if(!range.success)return reply.code(400).send({errMsg:'Invalid source range'});
    const src=await resolveClipSource(clip);
    if(!src)return reply.code(409).send({errMsg:'Wait for the original video to load.'});
    const start=range.data.start-src.offset,end=range.data.end-src.offset;
    if(start<-.001||end>src.durationSec+.1)return reply.code(400).send({errMsg:'The original is missing part of this edit.'});
    const fileInfo=fs.statSync(src.path);
    const hash=crypto.createHash('sha256').update(JSON.stringify(['lama-3',clip.id,fileInfo.size,fileInfo.mtimeMs,start,end])).digest('hex');
    const tag='repair-'+hash;
    const cached=readVault(ws).find(x=>x.tags?.includes(tag));
    if(cached)return {status:'done',item:withUrl(ws)(cached)};
    const current=repairJobs.get(ws);
    if(current?.status==='running'){
      if(current.id===hash)return current;
      return reply.code(409).send({errMsg:'Another repair is running in this workspace.'});
    }
    const job={id:hash,status:'running'} as {id:string;status:string;itemId?:string;error?:string};
    repairJobs.set(ws,job);
    const python=process.env.KLIPFORGE_RAW_PYTHON||'/usr/bin/python3';
    const run=async()=>{
      const file=path.join(vaultDir(ws),'.repair-'+crypto.randomBytes(12).toString('hex')+'.mp4');
      try{
        const scan=await execFileAsync(python,[path.resolve(__dirname,'../../scripts/detect_banner.py'),src.path,FFMPEG_BIN,
          String(Math.max(0,clip.start_ms/1000-src.offset)),String(Math.min(12,(clip.end_ms-clip.start_ms)/1000))],{timeout:90000});
        const region=JSON.parse(scan.stdout);
        if(!region){job.status='failed';job.error='No fixed banner detected. Your edit is unchanged.';return;}
        await execFileAsync(python,[path.resolve(__dirname,'../../scripts/ai_banner.py'),src.path,FFMPEG_BIN,FFPROBE_BIN,
          String(Math.max(0,start)),String(end-start),JSON.stringify(region),file],{timeout:Math.min(2147483647,600000+Math.ceil(end-start)*120000)});
        const item=await addVaultFile({workspaceId:ws,data:file,filename:'repair.mp4',name:'AI repair · '+clip.title,category:'Clips',tags:[tag,'ai repair']});
        job.itemId=item.id;job.status='done';
      }catch(e:any){
        console.error('AI repair failed',String(e.stderr||e.message).slice(-500));
        job.status='failed';job.error='AI repair could not finish. Check the local LaMa installation and disk space.';
      }finally{fs.rmSync(file,{force:true});}
    };
    void run();
    return reply.code(202).send(job);
  });
  app.get('/api/v1/ai-repair/:id',{preHandler:[requireRole('editor')]},async(req,reply)=>{
    const ws=req.user.workspaceId,job=repairJobs.get(ws);
    if(!job||job.id!==(req.params as {id:string}).id)return reply.code(404).send({errMsg:'Please start AI repair again.'});
    const item=job.itemId&&readVault(ws).find(v=>v.id===job.itemId);
    return {...job,item:item?withUrl(ws)(item):undefined};
  });
  const tracking = new Set<string>();
  app.post('/api/v1/vault/:id/track', {preHandler:[requireRole('editor')]}, async(req,reply)=>{
    const input=z.object({
      start:z.number().finite().nonnegative(), fps:z.number().int().min(24).max(60),
      frames:z.number().int().min(0).max(600),
      reverse:z.boolean().optional(),
      adaptive:z.boolean().optional(),hidden:z.boolean().optional(),
      identity:z.object({
        start:z.number().finite().nonnegative(),
        points:z.array(z.tuple([z.number().min(0).max(1),z.number().min(0).max(1)])).min(3).max(128)
      }).optional(),
      tap:z.tuple([z.number().min(0).max(1),z.number().min(0).max(1)]).optional(),
      points:z.array(z.tuple([z.number().min(0).max(1),z.number().min(0).max(1)])).min(3).max(128).optional()
    }).refine(d=>Boolean(d.tap)!==Boolean(d.points) && (d.tap||d.frames>0) &&
      (!d.adaptive || (d.frames<=96 && (d.tap ? !d.identity : d.identity?.points.length===d.points?.length))) &&
      (!d.reverse || (d.frames<=96 && d.start*d.fps+.01>=d.frames))).safeParse(req.body);
    if(!input.success) return reply.code(400).send({errMsg:'Check the outline and frame range.'});
    const ws=req.user.workspaceId;
    const {id}=req.params as {id:string};
    const asset=vaultMediaRefs(ws,[id])[id];
    if(!asset || asset.kind!=='video') return reply.code(404).send({errMsg:'Video unavailable.'});
    if(tracking.has(ws)) return reply.code(409).send({errMsg:'Another track is running. Try again shortly.'});
    const scale=Math.min(1,720/Math.max(asset.width,asset.height));
    const size=[asset.width,asset.height].map(n=>Math.max(2,Math.round(n*scale)));
    const opts={...input.data,size,stride:Math.max(2,Math.round(input.data.fps/10))};
    tracking.add(ws);
    try {
      const result=await execFileAsync(process.env.KLIPFORGE_RAW_PYTHON||'/usr/bin/python3',
        [path.resolve(__dirname,'../../scripts/track.py'),asset.path,FFMPEG_BIN,JSON.stringify(opts)],
        {timeout:120000,maxBuffer:2*1024*1024});
      return {keys:JSON.parse(result.stdout)};
    } catch {
      return reply.code(500).send({errMsg:input.data.tap
        ? 'Subject detection failed. Check the video and the local MobileSAM installation.'
        : 'Tracking failed. Check OpenCV and the source video.'});
    } finally {tracking.delete(ws);}
  });

  app.post('/api/v1/vault/raw/start',{preHandler:[requireRole('editor')]},async(req)=>{
    const id=crypto.randomBytes(16).toString('hex');
    fs.mkdirSync(rawFolder(req.user.workspaceId,id),{recursive:true});return {id};
  });
  app.post('/api/v1/vault/raw/:id/frame/:index',{preHandler:[requireRole('editor')],bodyLimit:MAX_UPLOAD},async(req,reply)=>{
    const parsed=z.object({id:z.string().regex(/^[a-f0-9]{32}$/),index:z.string().regex(/^\d{1,8}$/)}).safeParse(req.params);
    if(!parsed.success||!Buffer.isBuffer(req.body))return reply.code(400).send({errMsg:'Invalid frame'});
    const dir=rawFolder(req.user.workspaceId,parsed.data.id);
    fs.writeFileSync(path.join(dir,parsed.data.index.padStart(8,'0')+'.dng'),req.body,{flag:'wx'});
    return {ok:true};
  });
  app.post('/api/v1/vault/raw/:id/develop',{preHandler:[requireRole('editor')]},async(req,reply)=>{
    const {id}=req.params as {id:string};
    const result=z.object({name:z.string().max(80),fps:z.number().int().min(1).max(60),ev:z.number().min(-5).max(5),
      wb:z.enum(['auto','camera','daylight']),half:z.boolean(),recovery:z.boolean(),
      red:z.number().min(0.25).max(4),green:z.number().min(0.25).max(4),blue:z.number().min(0.25).max(4)}).safeParse(req.body);
    if(!result.success||!/^[a-f0-9]{32}$/.test(id))return reply.code(400).send({errMsg:'Check RAW settings'});
    const ws=req.user.workspaceId,dir=rawFolder(ws,id);
    if(!fs.existsSync(dir))return reply.code(404).send({errMsg:'Import expired'});
    const jobDir=dir+'-running';
    fs.renameSync(dir,jobDir);
    try{
      await execFileAsync(process.env.KLIPFORGE_RAW_PYTHON||'/usr/bin/python3',[path.resolve(__dirname,'../../scripts/develop_raw.py'),jobDir,JSON.stringify(result.data),FFMPEG_BIN],{timeout:7200000});
      const item=await addVaultFile({workspaceId:ws,data:path.join(jobDir,'edit.mp4'),filename:'raw.mp4',name:result.data.name,category:'Clips',tags:['raw','developed']});
      const master=item.id+'.master.mov';
      fs.renameSync(path.join(jobDir,'master.mov'),path.join(vaultDir(ws),master));
      return {item:withUrl(ws)(updateVaultItem(ws,item.id,{master})!)};
    }catch(e:any){
      console.error('RAW development:',String(e.stderr||e.message).slice(-350));
      return reply.code(422).send({errMsg:'Could not develop RAW. Use matching LibRaw-compatible frames and check free space.'});
    }finally{fs.rmSync(jobDir,{recursive:true,force:true});}
  });

  // ---- media --------------------------------------------------------------------------------
  app.get('/media/vault/:ws/:file', async (req, reply) => {
    const { ws, file } = req.params as { ws: string; file: string };
    const full = path.join(vaultDir(ws), path.basename(file));
    if (!fs.existsSync(full) || full.endsWith('index.json')) {
      return reply.status(404).send({ errMsg: 'Not found' });
    }
    return sendFileWithRange(req, reply, full, mimeFor(full));
  });

  app.get('/media/clip-source/:clipId', async (req, reply) => {
    const { clipId } = req.params as { clipId: string };
    const file = path.join(CLIPS_STORAGE_DIR, `${path.basename(clipId)}.src.mp4`);
    const owner = await prisma.clip.findFirst({ where: { id: path.basename(clipId) }, include: { project: true } });
    if (!owner || owner.project?.deleted_at || !fs.existsSync(file)) return reply.status(404).send({ errMsg: 'Not found' });
    return sendFileWithRange(req, reply, file, 'video/mp4');
  });

  app.get('/media/source/:projectId', async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const project = await prisma.project.findFirst({ where: { id: projectId, deleted_at: null } });
    const file = project ? projectSourcePath(project) : null;
    if (!file || !fs.existsSync(file)) return reply.status(404).send({ errMsg: 'Source not found' });
    return sendFileWithRange(req, reply, file, mimeFor(file) === 'application/octet-stream' ? 'video/mp4' : mimeFor(file));
  });

  // ---- vault --------------------------------------------------------------------------------
  const vaultUrl = (ws: string, file: string) => `/media/vault/${ws}/${file}`;
  const withUrl = (ws: string) => (it: any) => ({ ...it, url: vaultUrl(ws.replace(/[^a-zA-Z0-9_-]/g, ''), it.file) });

  app.get('/api/v1/vault', { preHandler: [requireAuth] }, async (req) => {
    const ws = req.user.workspaceId;
    await ensureStarterPack(ws);
    return { categories: VAULT_CATEGORIES, items: readVault(ws).map(withUrl(ws)) };
  });

  app.post(
    '/api/v1/vault',
    { preHandler: [requireRole('editor')], bodyLimit: MAX_UPLOAD },
    async (req, reply) => {
      const q = z
        .object({
          filename: z.string().min(1).max(200),
          name: z.string().max(80).optional(),
          category: z.enum(VAULT_CATEGORIES).optional(),
          tags: z.string().max(300).optional(),
        })
        .safeParse(req.query);
      if (!q.success) return reply.status(400).send({ code: 4002, errMsg: 'filename query parameter is required' });
      const ext = path.extname(q.data.filename).toLowerCase();
      if (!ALLOWED_VAULT_EXT.includes(ext)) {
        return reply.status(400).send({ code: 4002, errMsg: `Unsupported file type. Use ${ALLOWED_VAULT_EXT.join(', ')}` });
      }
      const body = req.body as Buffer;
      if (!Buffer.isBuffer(body) || body.length < 16) {
        return reply.status(400).send({ code: 4002, errMsg: 'Send the file as application/octet-stream' });
      }
      try {
        const item = await addVaultFile({
          workspaceId: req.user.workspaceId,
          data: body,
          filename: q.data.filename,
          name: q.data.name,
          category: q.data.category as VaultCategory | undefined,
          tags: (q.data.tags || '').split(',').filter(Boolean),
        });
        return reply.status(201).send({ item: withUrl(req.user.workspaceId)(item) });
      } catch (err: any) {
        return reply.status(err?.status || 500).send({ code: 4002, errMsg: err?.message || 'Upload failed' });
      }
    }
  );

  // ---- add another clip / a moment of the original video to the timeline -----------------------
  // Both are imported into the workspace vault (category "Clips") so the editor, preview and export
  // treat them like any other media. Re-importing the same clip version reuses the vault item.
  const fmtSrc = (t: number) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;

  app.post('/api/v1/vault/import-clip', { preHandler: [requireRole('editor')] }, async (req, reply) => {
    const body = z.object({ clipId: z.string().min(1) }).safeParse(req.body);
    if (!body.success) return reply.status(400).send({ code: 4002, errMsg: 'clipId is required' });
    const clip = await findOwnedClip(body.data.clipId, req.user.workspaceId);
    if (!clip) return reply.status(404).send({ code: 4004, errMsg: 'Clip not found' });
    const file = path.join(CLIPS_STORAGE_DIR, `${clip.id}.mp4`);
    if (!fs.existsSync(file)) return reply.status(409).send({ code: 4009, errMsg: 'This clip has no rendered video yet' });
    const ws = req.user.workspaceId;
    const version = `v:${Math.round(fs.statSync(file).mtimeMs)}`;
    const existing = readVault(ws).find((it) => it.tags.includes(`clip:${clip.id}`.toLowerCase()) && it.tags.includes(version));
    if (existing) return { item: withUrl(ws)(existing), reused: true };
    try {
      const item = await addVaultFile({
        workspaceId: ws,
        data: fs.readFileSync(file),
        filename: `${clip.id}.mp4`,
        name: String(clip.title || 'Clip').slice(0, 80),
        category: 'Clips',
        tags: [`clip:${clip.id}`, version, 'clip'],
      });
      return reply.status(201).send({ item: withUrl(ws)(item) });
    } catch (err: any) {
      return reply.status(err?.status || 500).send({ code: 4002, errMsg: err?.message || 'Import failed' });
    }
  });

  app.post('/api/v1/vault/import-source', { preHandler: [requireRole('editor')] }, async (req, reply) => {
    const body = z.object({ clipId: z.string().min(1), start: z.number().min(0), end: z.number().min(0) }).safeParse(req.body);
    if (!body.success) return reply.status(400).send({ code: 4002, errMsg: 'clipId, start and end are required' });
    const clip = await findOwnedClip(body.data.clipId, req.user.workspaceId);
    if (!clip) return reply.status(404).send({ code: 4004, errMsg: 'Clip not found' });
    const st = await clipSourceStatus(clip);
    if (st.status !== 'ready') {
      return reply.status(409).send({ code: 4009, errMsg: st.status === 'downloading' ? 'The original video is still downloading. Try again in a minute.' : 'The original video isn’t available for this clip' });
    }
    const src = st.source;
    const lo = Math.max(src.offset, Math.min(body.data.start, body.data.end));
    const hi = Math.min(src.offset + src.durationSec, Math.max(body.data.start, body.data.end));
    if (hi - lo < 0.3) return reply.status(400).send({ code: 4002, errMsg: 'Pick at least 0.3 s of the original video' });

    const tmp = path.join(CLIPS_STORAGE_DIR, `import_${crypto.randomBytes(5).toString('hex')}.mp4`);
    try {
      await execFileAsync(
        FFMPEG_BIN,
        ['-y', '-hide_banner', '-loglevel', 'error', '-ss', (lo - src.offset).toFixed(3), '-i', src.path, '-t', (hi - lo).toFixed(3),
          '-map', '0:v:0', '-map', '0:a:0?', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart', tmp],
        { timeout: Math.min(2147483647,Math.max(300000,(hi-lo)*10000)) }
      );
      const item = await addVaultFile({
        workspaceId: req.user.workspaceId,
        data: tmp,
        filename: 'source.mp4',
        name: `Original ${fmtSrc(lo)}–${fmtSrc(hi)}`,
        category: 'Clips',
        tags: [`source:${clip.project_id}`, 'source'],
      });
      return reply.status(201).send({ item: withUrl(req.user.workspaceId)(item) });
    } catch (err: any) {
      return reply.status(err?.status || 500).send({ code: 4002, errMsg: err?.message?.slice(0, 200) || 'Import failed' });
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  });

  app.patch('/api/v1/vault/:id', { preHandler: [requireRole('editor')] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = z
      .object({
        name: z.string().trim().min(1).max(80).optional(),
        category: z.enum(VAULT_CATEGORIES).optional(),
        tags: z.array(z.string().max(30)).max(12).optional(),
        hotkey: z.number().int().min(1).max(9).nullable().optional(),
        favorite: z.boolean().optional(), bin:z.string().trim().max(40).optional(),
      })
      .safeParse(req.body);
    if (!body.success) return reply.status(400).send({ code: 4002, errMsg: body.error.issues[0]?.message });
    const item = updateVaultItem(req.user.workspaceId, id, body.data as any);
    if (!item) return reply.status(404).send({ code: 4004, errMsg: 'Not found' });
    return { item: withUrl(req.user.workspaceId)(item) };
  });

  app.delete('/api/v1/vault/:id', { preHandler: [requireRole('editor')] }, async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!deleteVaultItem(req.user.workspaceId, id)) return reply.status(404).send({ code: 4004, errMsg: 'Not found' });
    return { ok: true };
  });

  app.post(
    '/api/v1/vault/:id/cutout',
    { preHandler: [requireRole('editor')], bodyLimit: MAX_UPLOAD },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const body = req.body as Buffer;
      if (!Buffer.isBuffer(body) || body.length < 64) {
        return reply.status(400).send({ code: 4002, errMsg: 'Send the mask video as application/octet-stream' });
      }
      try {
        const item = await createCutout(req.user.workspaceId, id, body);
        return reply.status(201).send({ item: withUrl(req.user.workspaceId)(item) });
      } catch (err: any) {
        return reply.status(err?.status || 500).send({ code: 4002, errMsg: err?.message || 'Cutout failed' });
      }
    }
  );

  // ---- timeline -----------------------------------------------------------------------------
  // Match short-time energy envelopes in a bounded window around the source cut.
  app.post('/api/v1/clips/:clipId/sync',{preHandler:[requireRole('editor')]},async(req,reply)=>{
    const clip=await findOwnedClip((req.params as any).clipId,req.user.workspaceId);
    const body=z.object({assetId:z.string().min(1).max(60),start:z.number().min(0).max(36000)}).safeParse(req.body);
    if(!clip||!body.success) return reply.code(400).send({errMsg:'Select a camera or audio track'});
    const id=body.data.assetId;
    const src=await resolveClipSource(clip);
    const ref=vaultMediaRefs(req.user.workspaceId,[id])[id];
    if(!src?.hasAudio || !ref?.hasAudio) return reply.code(409).send({errMsg:'Both recordings need audio'});
    const envelope=async(file:string,start:number)=>{
      const {stdout}=await execFileAsync(FFMPEG_BIN,['-v','error','-ss',String(start),'-i',file,'-t','60','-vn','-ac','1','-ar','4000','-f','s16le','-'],{encoding:'buffer',maxBuffer:600000,timeout:45000});
      const out=[];
      for(let i=0;i+160<=stdout.length;i+=160){
        let power=0;
        for(let j=i;j<i+160;j+=2)power+=stdout.readInt16LE(j)**2;
        out.push(Math.log(1+power));
      }
      return out;
    };
    const [x,y]=await Promise.all([envelope(src.path,Math.max(0,body.data.start-src.offset)),envelope(ref.path,0)]);
    let best=0,lag=0;
    for(let d=-1000;d<=1000;d++){
      const begin=Math.max(0,-d),end=Math.min(x.length,y.length-d),n=end-begin;
      if(n<150||n<Math.min(x.length,y.length)*0.5)continue;
      let a=0,b=0,c=0,e=0,f=0;
      for(let i=begin;i<end;i++){ const u=x[i],v=y[i+d]; a+=u;b+=v;c+=u*u;e+=v*v;f+=u*v; }
      const score=(n*f-a*b)/Math.sqrt((n*c-a*a)*(n*e-b*b));
      if(score>best){best=score;lag=d;}
    }
    if(best<0.42)return reply.code(409).send({errMsg:'No clear waveform match. Set the offset manually.'});
    return {offset:lag/50,score:best};
  });

  // Preview-only media. Cache by source identity, outside public clip storage.
  const proxies = new Map<string,Promise<void>>();
  app.post('/api/v1/clips/:clipId/proxy', { preHandler:[requireRole('editor')] }, async (req,reply)=>{
    const {clipId}=req.params as {clipId:string};
    const clip=await findOwnedClip(clipId,req.user.workspaceId);
    if(!clip || clip.project.deleted_at) return reply.code(404).send({errMsg:'Clip unavailable'});
    const src=await resolveClipSource(clip);
    if(!src) return reply.code(409).send({errMsg:'Wait for the original to be ready.'});
    const dir=path.resolve(CLIPS_STORAGE_DIR,'../editor-cache');
    fs.mkdirSync(dir,{recursive:true});
    const stamp=fs.statSync(src.path);
    const key=crypto.createHash('sha256').update([src.path,stamp.mtimeMs,stamp.size].join(':')).digest('hex');
    const file=path.join(dir,key+'.mp4');
    if(!fs.existsSync(file)){
      if(!proxies.has(key)){
        const temp=file+'.part.mp4';
        const job=execFileAsync(FFMPEG_BIN,['-v','error','-y','-i',src.path,'-map','0:v:0','-map','0:a:0?',
          '-vf','scale=640:640:force_original_aspect_ratio=decrease:force_divisible_by=2,fps=30',
          '-c:v','libx264','-preset','veryfast','-crf','26','-g','15','-pix_fmt','yuv420p','-c:a','aac','-b:a','96k','-movflags','+faststart',temp],
          {timeout:900000}).then(()=>fs.renameSync(temp,file)).finally(()=>{proxies.delete(key);fs.rmSync(temp,{force:true});});
        proxies.set(key,job);
      }
      try { await proxies.get(key); } catch { return reply.code(500).send({errMsg:'Preview transcode failed. Original retained.'}); }
    }
    return reply.send({url:'/media/editor-proxy/'+key+'.mp4'});
  });
  app.get('/media/editor-proxy/:file',async(req,reply)=>{
    const {file}=req.params as {file:string};
    const full=path.resolve(CLIPS_STORAGE_DIR,'../editor-cache',file);
    if(!/^[a-f0-9]{64}\.mp4$/.test(file)||!fs.existsSync(full)) return reply.code(404).send();
    return sendFileWithRange(req,reply,full,'video/mp4');
  });

  app.get('/api/v1/clips/:clipId/timeline', { preHandler: [requireAuth] }, async (req, reply) => {
    const { clipId } = req.params as { clipId: string };
    const clip = await findOwnedClip(clipId, req.user.workspaceId);
    if (!clip) return reply.status(404).send({ code: 4004, errMsg: 'Clip not found' });
    const doc = (clip.edit_doc_json || {}) as any;
    const st = await clipSourceStatus(clip);
    const resolved = st.status === 'ready' ? st.source : null;
    const timeline: Timeline =
      doc.timeline ||
      defaultTimeline({ srcIn: clip.start_ms / 1000, srcOut: clip.end_ms / 1000, captions: clipCaptions(clip) });
    const job = activeJobByClip.get(clip.id);
    return {
      clip: {
        id: clip.id,
        title: clip.title,
        projectId: clip.project_id,
        projectName: clip.project.name,
      },
      timeline,
      goal: doc.goal || null,
      teams: (clip.project.options_json as any)?.teams || null,
      source: resolved
        ? { status: 'ready', url: resolved.url, offset: resolved.offset, width: resolved.width, height: resolved.height, hasAudio: resolved.hasAudio, durationSec: resolved.durationSec }
        : { status: st.status, error: st.status === 'failed' ? st.error : undefined },
      activeExport: job ? jobs.get(job) || null : null,
    };
  });

  app.put('/api/v1/clips/:clipId/timeline', { bodyLimit: 8*1024*1024, preHandler: [requireRole('editor')] }, async (req, reply) => {
    const { clipId } = req.params as { clipId: string };
    const clip = await findOwnedClip(clipId, req.user.workspaceId);
    if (!clip) return reply.status(404).send({ code: 4004, errMsg: 'Clip not found' });
    const parsed = timelineSchema.safeParse((req.body as any)?.timeline);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return reply
        .status(400)
        .send({ code: 4002, errMsg: `${issue?.path?.join('.') || 'timeline'}: ${issue?.message || 'invalid'}` });
    }
    const tl = parsed.data as Timeline;
    const vault = new Set(readVault(req.user.workspaceId).map((x) => x.id));
    const missing = [
      ...tl.base.filter((s) => s.assetId).map((s) => s.assetId!),
      ...tl.overlays.map((o) => o.assetId),
      ...tl.audio.map((a) => a.assetId),
    ].find((id) => !vault.has(id));
    if (missing) return reply.status(400).send({ code: 4002, errMsg: `Unknown vault asset ${missing}` });
    await prisma.clip.update({
      where: { id: clip.id },
      data: {
        edit_doc_json: {
          ...((clip.edit_doc_json || {}) as any),
          timeline: tl,
          captions: tl.captions,
          captionsEdited: true,
        },
      },
    });
    return { ok: true, durationSec: timelineDuration(tl) };
  });

  // Reset: drop every manual edit (timeline + caption edits) and re-render the generated clip.
  app.delete('/api/v1/clips/:clipId/timeline', { preHandler: [requireRole('editor')] }, async (req, reply) => {
    const { clipId } = req.params as { clipId: string };
    const clip = await findOwnedClip(clipId, req.user.workspaceId);
    if (!clip) return reply.status(404).send({ code: 4004, errMsg: 'Clip not found' });
    const running = activeJobByClip.get(clip.id);
    if (running && ['queued', 'rendering'].includes(jobs.get(running)?.status || '')) {
      return reply.status(409).send({ code: 4009, errMsg: 'An export is running for this clip' });
    }
    const { timeline, timelineDuration: _d, captions, captionsEdited, ...rest } = (clip.edit_doc_json || {}) as any;
    void timeline; void _d; void captions; void captionsEdited;
    const generated = captionsForSegment(
      { startMs: clip.start_ms, endMs: clip.end_ms, goal: rest.goal },
      { ...((clip.project.options_json || {}) as any), ...rest }
    );
    const ws = await prisma.workspace.findUniqueOrThrow({ where: { id: clip.project.workspace_id }, include: { plan: true } });
    const rendered = await renderClipWithFfmpeg({
      clipId: clip.id,
      sourceFilePath: projectSourcePath(clip.project),
      projectId: clip.project_id,
      sourceUrl: clip.project.source_url,
      peakSec: rest.goal?.offsetSec !== undefined ? clip.start_ms / 1000 + rest.goal.offsetSec + 0.6 : undefined,
      startMs: clip.start_ms,
      endMs: clip.end_ms,
      ratio: clip.ratio,
      res: ws.plan.max_res === '4k' ? '1080p' : '720p',
      captions: generated,
    });
    if (!rendered.bytes) return reply.status(500).send({ code: 5000, errMsg: 'Re-render failed' });
    const updated = await prisma.clip.update({
      where: { id: clip.id },
      data: { stale: false, edit_doc_json: { ...rest, ...(generated.length ? { captions: generated } : {}) } },
    });
    return { ok: true, videoUrl: `/media/clips/${clip.id}.mp4?v=${new Date(updated.updated_at).getTime()}` };
  });

  // One-click auto-edit (not saved): the editor loads it as an unsaved change to review.
  app.post('/api/v1/clips/:clipId/meme-it', { preHandler: [requireRole('editor')] }, async (req, reply) => {
    const { clipId } = req.params as { clipId: string };
    const clip = await findOwnedClip(clipId, req.user.workspaceId);
    if (!clip) return reply.status(404).send({ code: 4004, errMsg: 'Clip not found' });
    const settings = memeOptions.optional().safeParse(req.body);
    if (!settings.success) return reply.code(400).send({ errMsg: 'Check the format and caption settings.' });
    if (!settings.data || ['classic', 'auto'].includes(settings.data.format)) await ensureStarterPack(req.user.workspaceId);
    const tl = await memeItFor(clip, req.user.workspaceId, settings.data);
    if (!tl) return reply.status(400).send({ code: 4002, errMsg: 'Meme it works on goal and gunfight clips' });
    if ('error' in tl) return reply.status(502).send({ code: 5002, errMsg: tl.error });
    return { timeline: tl, durationSec: timelineDuration(tl) };
  });

  // Batch: auto-edit, save and export every goal clip of a project (exports run one by one).
  app.post('/api/v1/projects/:projectId/meme-it-all', { preHandler: [requireRole('editor')] }, async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const project = await prisma.project.findFirst({
      where: { id: projectId, workspace_id: req.user.workspaceId, deleted_at: null },
    });
    if (!project) return reply.status(404).send({ code: 4004, errMsg: 'Project not found' });
    const settings = memeOptions.optional().safeParse(req.body);
    if (!settings.success) return reply.code(400).send({ errMsg: 'Check the format and caption settings.' });
    if (!settings.data || ['classic', 'auto'].includes(settings.data.format)) await ensureStarterPack(req.user.workspaceId);
    const clips = await prisma.clip.findMany({ where: { project_id: projectId }, include: { project: true } });
    const queued: Array<{ clipId: string; jobId: string }> = [];
    const failures: string[] = [];
    for (const clip of [...clips].sort((a: any, b: any) => a.start_ms - b.start_ms)) {
      const running = activeJobByClip.get(clip.id);
      if (running && ['queued', 'rendering'].includes(jobs.get(running)?.status || '')) continue;
      const tl = await memeItFor(clip, req.user.workspaceId, settings.data);
      if (!tl) continue;
      if ('error' in tl) {
        failures.push(tl.error);
        continue;
      }
      await prisma.clip.update({
        where: { id: clip.id },
        data: {
          edit_doc_json: { ...((clip.edit_doc_json || {}) as any), timeline: tl, captions: tl.captions, captionsEdited: true },
        },
      });
      queued.push({ clipId: clip.id, jobId: queueExport(clip, tl, req.user.workspaceId).id });
    }
    if (queued.length === 0) {
      return reply.status(failures.length ? 502 : 400).send({
        code: failures.length ? 5002 : 4002,
        errMsg: failures[0] || 'No goal or gunfight clips to edit in this project',
      });
    }
    return { queued, failed: failures.length };
  });

  app.get('/api/v1/clips/:clipId/source', { preHandler: [requireAuth] }, async (req, reply) => {
    const { clipId } = req.params as { clipId: string };
    const clip = await findOwnedClip(clipId, req.user.workspaceId);
    if (!clip) return reply.status(404).send({ code: 4004, errMsg: 'Clip not found' });
    const st = await clipSourceStatus(clip);
    if (st.status !== 'ready') return { status: st.status, error: st.status === 'failed' ? st.error : undefined };
    const r = st.source;
    return { status: 'ready', url: r.url, offset: r.offset, width: r.width, height: r.height, hasAudio: r.hasAudio, durationSec: r.durationSec };
  });

  app.post('/api/v1/clips/:clipId/source/retry', { preHandler: [requireRole('editor')] }, async (req, reply) => {
    const { clipId } = req.params as { clipId: string };
    const clip = await findOwnedClip(clipId, req.user.workspaceId);
    if (!clip) return reply.status(404).send({ code: 4004, errMsg: 'Clip not found' });
    clipSourceFailures.delete(clip.id);
    return clipSourceStatus(clip);
  });

  const compoundFile=(ws:string,id:string)=>path.join(vaultDir(ws),'sequences',id+'.json');
  app.get('/api/v1/clips/:clipId/compound/:id',{preHandler:[requireAuth]},async(req,reply)=>{
    const {clipId,id}=req.params as {clipId:string;id:string};
    const file=compoundFile(req.user.workspaceId,id);
    if(!/^va_[a-f0-9]+$/.test(id)||!fs.existsSync(file))return reply.code(404).send({errMsg:'This snapshot has no saved edit document.'});
    const doc=JSON.parse(fs.readFileSync(file,'utf8'));
    if(doc.clipId!==clipId)return reply.code(409).send({errMsg:'Open this sequence inside its original clip.'});
    return {timeline:doc.timeline};
  });
  app.post('/api/v1/clips/:clipId/delivery/:format',{preHandler:[requireRole('editor')]},async(req,reply)=>{
    const {clipId,format}=req.params as {clipId:string;format:string};
    const kind=z.enum(['hevc','mkv','prores','dnxhr','a1','fx','compound','aaf','exchange']).safeParse(format);
    if(!kind.success) return reply.code(400).send({errMsg:'Unsupported format'});
    const clip=await findOwnedClip(clipId,req.user.workspaceId);
    if(!clip||clip.project.deleted_at) return reply.code(404).send({errMsg:'Clip unavailable'});
    const raw=kind.data==='compound' && (req.body as any)?.timeline || (clip.edit_doc_json as any).timeline;
    const parsed=timelineSchema.safeParse(raw);
    if(!parsed.success)return reply.code(400).send({errMsg:parsed.error.issues[0].message});
    const tl=parsed.data as Timeline;
    const delivery=kind.data;
    const ext={exchange:'zip',aaf:'aaf',compound:'mp4',hevc:'mp4',mkv:'mkv',prores:'mov',dnxhr:'mov',a1:'wav',fx:'wav'}[delivery];
    const dir=path.resolve(CLIPS_STORAGE_DIR,'../editor-cache');
    fs.mkdirSync(dir,{recursive:true});
    const file=path.join(dir,crypto.randomBytes(16).toString('hex')+'.'+ext);
    const run=exportChain.then(async()=>{
      const src=await resolveClipSource(clip);
      const ids=[...tl.base,...tl.audio,...tl.overlays].map(x=>x.assetId).filter(Boolean) as string[];
      if(delivery==='exchange'){
        const master=file+'.mov', manifest=file+'.json';
        const timeline=shiftForSource(tl,src?.offset||0);
        const assets=vaultMediaRefs(req.user.workspaceId,ids);
        const usesSource=tl.base.some(s=>s.kind==='source'||(s.kind==='freeze'&&s.freezeOf!=='asset'));
        try{
          await renderTimeline({timeline,assets,source:src,outPath:master,delivery:'prores'});
          fs.writeFileSync(manifest,JSON.stringify({
            timeline,durations:timeline.base.map(segmentDuration),
            assets:usesSource&&src?{...assets,source:{path:src.path,hasAudio:src.hasAudio}}:assets
          }));
          await execFileAsync(process.env.KLIPFORGE_RAW_PYTHON||'/usr/bin/python3',
            [path.resolve(__dirname,'../../scripts/exchange.py'),manifest,master,file],{timeout:1800000});
        }catch(e){fs.rmSync(file,{force:true});throw e;}
        finally{for(const name of [master,manifest])fs.rmSync(name,{force:true});}
        return;
      }
      if(delivery==='aaf'){
        const stems=[file+'.base.wav',file+'.effects.wav'];
        try{
          for(const [i,stem] of (['a1','fx'] as const).entries()){
            await renderTimeline({timeline:shiftForSource({...tl,mix:undefined},src?.offset||0),
              assets:vaultMediaRefs(req.user.workspaceId,ids),source:src,outPath:stems[i],delivery:stem});
          }
          await execFileAsync(PYTHON_BIN,[path.resolve(__dirname,'../../scripts/audio_aaf.py'),file,...stems],{timeout:120000});
        }catch(e){fs.rmSync(file,{force:true});throw e;}
        finally{for(const name of stems)fs.rmSync(name,{force:true});}
        return;
      }
      await renderTimeline({timeline:shiftForSource({...tl,mix:ext==='wav'?undefined:tl.mix},src?.offset||0),
        assets:vaultMediaRefs(req.user.workspaceId,ids),source:src,outPath:file,delivery:delivery==='compound'?undefined:delivery});
    });
    exportChain=run.catch(()=>{});
    try{await run;}catch(e:any){console.error('Delivery failed',String(e.stderr||e.message).slice(-400));return reply.code(500).send({errMsg:'Could not encode this format. Check the source and encoder.'});}
    if(delivery==='compound'){
      try{

        const item=await addVaultFile({workspaceId:req.user.workspaceId,data:file,filename:'compound.mp4',category:'Clips',name:'Compound · '+clip.title,tags:['compound']});
        const sidecar=compoundFile(req.user.workspaceId,item.id);
        fs.mkdirSync(path.dirname(sidecar),{recursive:true});
        fs.writeFileSync(sidecar,JSON.stringify({clipId:clip.id,timeline:tl}));
        return {item:withUrl(req.user.workspaceId)(item)};
      }finally{fs.rmSync(file,{force:true});}
    }
    const stream=fs.createReadStream(file);
    stream.on('close',()=>fs.rmSync(file,{force:true}));
    return reply.type('application/octet-stream').header('Content-Length',fs.statSync(file).size).send(stream);
  });

  app.post('/api/v1/clips/:clipId/timeline/export', { preHandler: [requireRole('editor')] }, async (req, reply) => {
    const { clipId } = req.params as { clipId: string };
    const clip = await findOwnedClip(clipId, req.user.workspaceId);
    if (!clip) return reply.status(404).send({ code: 4004, errMsg: 'Clip not found' });
    const running = activeJobByClip.get(clip.id);
    if (running && ['queued', 'rendering'].includes(jobs.get(running)?.status || '')) {
      return { jobId: running };
    }
    const tl = ((clip.edit_doc_json || {}) as any).timeline as Timeline | undefined;
    if (!tl) return reply.status(400).send({ code: 4002, errMsg: 'Save the timeline first' });

    const job = queueExport(clip, tl, req.user.workspaceId);
    return reply.status(202).send({ jobId: job.id });
  });

  app.get('/api/v1/export-jobs/:jobId', { preHandler: [requireAuth] }, async (req, reply) => {
    const { jobId } = req.params as { jobId: string };
    const job = jobs.get(jobId);
    if (!job || job.workspaceId !== req.user.workspaceId) return reply.status(404).send({ code: 4004, errMsg: 'Not found' });
    return {
      id: job.id,
      status: job.status,
      progress: job.status === 'rendering' ? Math.min(0.95, job.progress + (Date.now() - job.startedAt) / 400000) : job.progress,
      error: job.error,
      videoUrl: job.videoUrl,
    };
  });
}
