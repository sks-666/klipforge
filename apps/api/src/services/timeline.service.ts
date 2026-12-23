import {execFile} from 'child_process';
import {promisify} from 'util';
import fs from 'fs';
import { z } from 'zod';
import os from 'os';
import path from 'path';
import {
  CAPTION_ANIMS,
  CAPTION_STYLES,
  CaptionCue,
  captionChains,
  captionInputArgs,
  renderCaptionCards,
  runFfmpegEncode,
} from './captions.service';


// ---------------------------------------------------------------------------------------------
// Timeline document (stored in clip.edit_doc_json.timeline). All times are seconds.
//   base      V1: sequential segments (ripple) — source ranges, meme cutaways, freeze frames
//   overlays  V2–V4: PiP / green screen / cutouts with keyframes, chroma key, blend mode
//   audio     A2–A4: SFX & meme audio (A1 is the base segments' own audio)
//   camera    punch-zoom keys applied to the composed V1 canvas
// ---------------------------------------------------------------------------------------------
export const BLEND_MODES = ['normal', 'screen', 'multiply', 'overlay'] as const;
export type BlendMode = (typeof BLEND_MODES)[number];

export interface Keyframe {
  /** seconds from the item's start */
  t: number;
  /** centre, fractions of the canvas */
  x: number;
  y: number;
  /** 1 = default size (60% of canvas width, or cover for full-frame items) */
  scale: number;
  rotation: number;
  /** 0..1 */
  opacity: number;
  /** curve from this key to the next */
  ease?: Ease;
}

export const EASES = ['linear', 'easeOut', 'easeInOut', 'bounce'] as const;
export type Ease = (typeof EASES)[number];
export const TRANSITIONS = ['none', 'flash', 'zoom', 'whip', 'glitch', 'dissolve', 'wipe'] as const;
export type Transition = (typeof TRANSITIONS)[number];
/** seconds a transition spans around a cut (before, after) */
export const TRANSITION_SPAN: [number, number] = [0.12, 0.28];

export const easeFn: Record<Ease, (u: number) => number> = {
  linear: (u) => u,
  easeOut: (u) => 1 - Math.pow(1 - u, 3),
  easeInOut: (u) => (u < 0.5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2),
  bounce: (u) => {
    const n = 7.5625;
    const d = 2.75;
    if (u < 1 / d) return n * u * u;
    if (u < 2 / d) return n * (u -= 1.5 / d) * u + 0.75;
    if (u < 2.5 / d) return n * (u -= 2.25 / d) * u + 0.9375;
    return n * (u -= 2.625 / d) * u + 0.984375;
  },
};

/** Bakes eased keyframe segments into extra linear points (exact match with the preview curve). */
export function expandEasing(keys: Keyframe[], samples = 10): Keyframe[] {
  const k = [...keys].sort((a, b) => a.t - b.t);
  const out: Keyframe[] = [];
  for (let i = 0; i < k.length; i++) {
    out.push(k[i]);
    const next = k[i + 1];
    const ease = k[i].ease || 'linear';
    if (!next || ease === 'linear') continue;
    for (let j = 1; j < samples; j++) {
      const u = j / samples;
      const e = easeFn[ease](u);
      out.push({
        t: k[i].t + (next.t - k[i].t) * u,
        x: k[i].x + (next.x - k[i].x) * e,
        y: k[i].y + (next.y - k[i].y) * e,
        scale: k[i].scale + (next.scale - k[i].scale) * e,
        rotation: k[i].rotation + (next.rotation - k[i].rotation) * e,
        opacity: k[i].opacity + (next.opacity - k[i].opacity) * e,
      });
    }
  }
  return out;
}

export interface BaseSegment {
  id: string;
  kind: 'source' | 'asset' | 'freeze';
  /** asset segments, or freeze frames taken from an asset */
  assetId?: string;
  repairOffset?: number;
  /** source/asset range (seconds in that media); freeze uses srcIn as the held frame */
  srcIn: number;
  srcOut: number;
  speed: number;
  preservePitch: boolean;
  /** freeze frames only */
  freezeDur?: number;
  freezeOf?: 'source' | 'asset';
  muted?: boolean; audioCut?: number; endSpeed?: number;
  /** effect on the cut into this segment */
  transitionIn?: Transition;
}

export interface OverlayItem {
  id: string;
  track: 2 | 3 | 4;
  assetId: string;
  start: number;
  end: number;
  assetIn: number;
  keyframes: Keyframe[];
  blend: BlendMode;
  fullFrame?: boolean; angle?: boolean; mask?: 'ellipse'|'rectangle';
  roto?:{smooth?:number;keys:Array<{t:number;hidden?:boolean;points:[number,number][]}>;invert:boolean;feather:number};
  chroma?: { enabled: boolean; color: string; similarity: number; smoothness: number; spill: number };
}

export interface AudioItem {
  id: string;
  track: 2 | 3 | 4;
  assetId: string;
  start: number;
  end: number;
  assetIn: number;
  gainDb: number;
  levels?: {t:number;v:number}[]; linkedTo?: string;
}

export interface CameraKey {
  t: number;
  scale: number;
  x: number;
  y: number;
  /** shake amplitude in px at this key (decays to the next key) */
  shake: number;
}

export interface Timeline {
  color?: { exposure: number; contrast: number; warmth: number; saturation: number; hue: number };
  mix?: { volume: number; bass: number; treble: number; compressor: boolean; denoise: boolean; lufs: number };
  output?: { fadeIn: number; fadeOut: number; mbps: number; rate: 'auto'|'cbr'|'vbr'; blend: boolean; flow?:boolean; rec709?:boolean };
  lut?: {name:string; cube:string};
  angles?: Array<{assetId:string;offset:number}>;
  stage?: 'Assembly'|'Rough cut'|'Fine cut'|'Picture lock';

  version: 1;
  fps: number;
  width: number;
  height: number;
  canvas: { mode: 'pillarbox' | 'fill'; blur: number; dim: number; fgScale: number; fgY: number; fillX: number; repair?: {x:number;y:number;width:number;height:number}; trim?: {edge:'top'|'bottom'|'left'|'right';percent:number} };
  base: BaseSegment[];
  overlays: OverlayItem[];
  audio: AudioItem[];
  camera: CameraKey[];
  baseAudio: { gainDb: number; duck: boolean; duckDb: number };
  captions: CaptionCue[];
}

/** Minimal media facts the engine needs about a vault asset. */
export interface MediaRef {
  path: string;
  kind: 'video' | 'image' | 'gif' | 'audio';
  width: number;
  height: number;
  durationSec: number;
  hasAudio: boolean;
  hasAlpha: boolean;
  peakDb: number;
}

// ---- validation -------------------------------------------------------------------------------
const num = (min: number, max: number) => z.number().finite().min(min).max(max);
const hex = z.string().regex(/^#[0-9a-fA-F]{6}$/);
const keyframe = z.object({
  t: z.number().finite().nonnegative(),
  x: num(-1, 2),
  y: num(-1, 2),
  scale: num(0.05, 8),
  ease: z.enum(EASES).optional(),
  rotation: num(-720, 720),
  opacity: num(0, 1),
});
function validCube(text:string){
  let size=0, rows=0;
  for(const line of text.split(/\r?\n/)){
    const s=line.split('#')[0].trim();
    if(!s || /^TITLE\s/.test(s))continue;
    if(/^LUT_3D_SIZE\s+\d+$/.test(s)){
      if(size)return false;
      size=Number(s.split(/\s+/)[1]);
      if(size<2||size>17)return false;
      continue;
    }
    if(/^DOMAIN_(MIN|MAX)\s/.test(s)){
      const values=s.split(/\s+/).slice(1);
      if(values.length!==3||!values.every(v=>Number(v)===(s.startsWith('DOMAIN_MIN')?0:1)))return false;
      continue;
    }
    const numbers=s.split(/\s+/);
    if(!size||numbers.length!==3||numbers.some(v=>!Number.isFinite(Number(v))||Math.abs(Number(v))>8))return false;
    rows++;
  }
  return size>=2&&rows===size**3;
}
export const timelineSchema = z.object({
  version: z.literal(1),
  fps: z.number().int().min(24).max(60),
  width: z.number().int().min(360).max(3840),
  height: z.number().int().min(360).max(3840),
  lut:z.object({name:z.string().max(128),cube:z.string().max(400000).refine(validCube,'Use a normalized 2–17 point .cube LUT')}).optional(),
  angles:z.array(z.object({assetId:z.string().max(60),offset:num(-36000,36000)})).max(8).optional(),
  stage: z.enum(['Assembly','Rough cut','Fine cut','Picture lock']).optional(),
  color: z.object({ exposure:num(-1,1), contrast:num(0.5,1.5), warmth:num(-1,1), saturation:num(0,2), hue:num(-180,180) }).optional(),
  mix: z.object({ volume:num(-40,6), bass:num(-12,12), treble:num(-12,12), compressor:z.boolean(), denoise:z.boolean(), lufs:num(-24,0) }).optional(),
  output: z.object({fadeIn:num(0,5),fadeOut:num(0,5),mbps:num(1,100),rate:z.enum(['auto','cbr','vbr']),blend:z.boolean(),flow:z.boolean().optional(),rec709:z.boolean().optional()}).optional(),
  canvas: z.object({
    mode: z.enum(['pillarbox', 'fill']),
    blur: num(0, 80),
    dim: num(0.2, 1),
    fgScale: num(0.4, 2.5),
    fgY: num(0, 1),
    fillX: num(0, 1),
    repair:z.object({x:num(0,1),y:num(0,1),width:num(.01,1),height:num(.01,.3)})
      .refine(b=>b.x+b.width<=1.000001&&b.y+b.height<=1.000001).optional(),
    trim:z.object({edge:z.enum(['top','bottom','left','right']),percent:z.number().int().min(1).max(30)}).optional(),
  }),
  base: z
    .array(
      z.object({
        id: z.string().min(1).max(40),
        kind: z.enum(['source', 'asset', 'freeze']),
        assetId: z.string().max(60).optional(),
        repairOffset:z.number().finite().nonnegative().optional(),
        srcIn: z.number().finite().nonnegative(),
        srcOut: z.number().finite().nonnegative(),
        speed: num(0.1, 8),
        preservePitch: z.boolean(),
        freezeDur: num(0.1, 30).optional(),
        freezeOf: z.enum(['source', 'asset']).optional(),
        muted: z.boolean().optional(), audioCut: num(-5,5).optional(), endSpeed:num(0.25,4).optional(),
        transitionIn: z.enum(TRANSITIONS).optional(),
      })
    )
    .min(1)
    .max(80),
  overlays: z
    .array(
      z.object({
        id: z.string().min(1).max(40),
        track: z.union([z.literal(2), z.literal(3), z.literal(4)]),
        assetId: z.string().min(1).max(60),
        start: z.number().finite().nonnegative(),
        end: z.number().finite().nonnegative(),
        assetIn: z.number().finite().nonnegative(),
        keyframes: z.array(keyframe).min(1).max(400),
        blend: z.enum(BLEND_MODES),
        fullFrame: z.boolean().optional(), angle:z.boolean().optional(), mask:z.enum(['ellipse','rectangle']).optional(),
        roto:z.object({smooth:num(0,1).optional(),keys:z.array(z.object({t:z.number().finite().nonnegative(),hidden:z.boolean().optional(),points:z.array(z.tuple([num(0,1),num(0,1)])).min(3).max(128)})).min(1).max(2000)
          .refine(list=>list.every(k=>k.points.length===list[0].points.length),'Mask point counts differ'),
          invert:z.boolean(),feather:num(0,0.05)}).optional(),
        chroma: z
          .object({
            enabled: z.boolean(),
            color: hex,
            similarity: num(0, 1),
            smoothness: num(0, 1),
            spill: num(0, 1),
          })
          .optional(),
      })
    )
    .max(60),
  audio: z
    .array(
      z.object({
        id: z.string().min(1).max(40),
        track: z.union([z.literal(2), z.literal(3), z.literal(4)]),
        assetId: z.string().min(1).max(60),
        start: z.number().finite().nonnegative(),
        end: z.number().finite().nonnegative(),
        assetIn: z.number().finite().nonnegative(),
        gainDb: num(-40, 12),
        levels:z.array(z.object({t:z.number().finite().nonnegative(),v:num(-60,6)})).max(40).optional(),
        linkedTo: z.string().max(40).optional(),
      })
    )
    .max(80),
  camera: z
    .array(z.object({ t: z.number().finite().nonnegative(), scale: num(1, 6), x: num(0, 1), y: num(0, 1), shake: num(0, 60) }))
    .max(400),
  baseAudio: z.object({ gainDb: num(-40, 12), duck: z.boolean(), duckDb: num(-40, 0) }),
  captions: z
    .array(
      z.object({
        id: z.string().min(1).max(40),
        text: z.string().max(160),
        style: z.enum(CAPTION_STYLES as [string, ...string[]]),
        color: z.string().regex(/^#[0-9a-fA-F]{3,8}$/).optional(),
        size: num(0.02, 0.4),
        startSec: z.number().finite().nonnegative(),
        endSec: z.number().finite().nonnegative(),
        yFrac: num(0, 1),
        xFrac: num(0, 1).optional(),
        anim: z.enum(CAPTION_ANIMS as [string, ...string[]]),
        left: z.object({ text: z.string().max(40), color: hex }).optional(),
        right: z.object({ text: z.string().max(40), color: hex }).optional(),
      })
    )
    .max(60),
}).refine(t => [
  '1080x1920','1920x1080','1080x1080','1080x1350','1920x804','720x1280','1280x720','3840x2160','2160x3840'
].includes(t.width+'x'+t.height), 'Choose a supported sequence size');

// ---- timing ---------------------------------------------------------------------------------
export const segmentDuration = (s: BaseSegment) =>
  s.kind === 'freeze' ? Math.max(0.1, s.freezeDur || 1) : Math.max(0.05, 2*(s.srcOut - s.srcIn) / (s.speed+(s.endSpeed??s.speed)));

export const timelineDuration = (tl: Pick<Timeline, 'base'>) =>
  tl.base.reduce((sum, s) => sum + segmentDuration(s), 0);

export function defaultTimeline(params: { srcIn: number; srcOut: number; captions: CaptionCue[] }): Timeline {
  return {
    version: 1,
    fps: 60,
    width: 1080,
    height: 1920,
    canvas: { mode: 'pillarbox', blur: 35, dim: 0.8, fgScale: 1, fgY: 0.5, fillX: 0.5 },
    base: [
      {
        id: 'seg_src',
        kind: 'source',
        srcIn: params.srcIn,
        srcOut: params.srcOut,
        speed: 1,
        preservePitch: true,
      },
    ],
    overlays: [],
    audio: [],
    camera: [],
    baseAudio: { gainDb: 0, duck: true, duckDb: -12 },
    captions: params.captions,
  };
}

// ---- expression helpers ---------------------------------------------------------------------
const f = (n: number, d = 4) => (Number.isFinite(n) ? n.toFixed(d) : '0');

/**
 * Piecewise-linear expression of `tvar` through (t, v) points, as a balanced if() tree
 * (ffmpeg's parser rejects deep nesting). Constant before the first and after the last point.
 */
export function piecewise(points: Array<{ t: number; v: number }>, tvar = 't'): string {
  const pts = [...points].sort((a, b) => a.t - b.t);
  if (pts.length === 0) return '0';
  if (pts.length === 1 || pts.every((p) => Math.abs(p.v - pts[0].v) < 1e-6)) return f(pts[0].v);
  const segs: Array<{ t0: number; a: number; slope: number }> = [{ t0: -1e9, a: pts[0].v, slope: 0 }];
  for (let i = 0; i + 1 < pts.length; i++) {
    const dt = pts[i + 1].t - pts[i].t;
    segs.push({ t0: pts[i].t, a: pts[i].v, slope: dt > 1e-6 ? (pts[i + 1].v - pts[i].v) / dt : 0 });
  }
  segs.push({ t0: pts[pts.length - 1].t, a: pts[pts.length - 1].v, slope: 0 });
  const tree = (lo: number, hi: number): string => {
    if (hi - lo === 1) {
      const s = segs[lo];
      return s.slope === 0 ? f(s.a) : `(${f(s.a)}+${f(s.slope, 6)}*(${tvar}-${f(s.t0, 3)}))`;
    }
    const mid = (lo + hi) >> 1;
    return `if(lt(${tvar},${f(segs[mid].t0, 3)}),${tree(lo, mid)},${tree(mid, hi)})`;
  };
  return tree(0, segs.length);
}

/** Escape commas for use inside a filter option value that is not quoted. */
const esc = (expr: string) => expr.replace(/,/g, '\\,');

function hexToFfmpeg(hexColor: string) {
  return `0x${hexColor.replace('#', '').toUpperCase()}`;
}

function atempoChain(speed: number): string[] {
  const out: string[] = [];
  let s = speed;
  while (s < 0.5) {
    out.push('atempo=0.5');
    s /= 0.5;
  }
  while (s > 2) {
    out.push('atempo=2');
    s /= 2;
  }
  if (Math.abs(s - 1) > 1e-3) out.push(`atempo=${f(s, 5)}`);
  return out;
}

// ---- export graph ---------------------------------------------------------------------------
export interface RenderPlan {
  /** full ffmpeg args for the given encoder args */
  build: (encoderArgs: string[]) => string[];
  durationSec: number;
}

/**
 * Compiles a timeline into one ffmpeg invocation (1080x1920, timeline fps).
 * Captions are burned in afterwards by applyCaptionOverlays.
 */
export function buildTimelineRender(params: {
  timeline: Timeline;
  source: { path: string; width: number; height: number; hasAudio: boolean } | null;
  assets: Record<string, MediaRef>;
  delivery?: 'hevc'|'prores'|'mkv'|'dnxhr'|'a1'|'fx';
  outPath: string;
  lutPath?:string; scratch?:string;
  /** caption cards (PNG paths, in timeline.captions order) burned in the same pass */
  captionCards?: string[];
  /** also write a caption-free copy */
  cleanOutPath?: string;
}): RenderPlan {
  const { timeline: tl, assets, source } = params;
  const W = tl.width;
  const H = tl.height;
  const FPS = tl.fps;
  const total = timelineDuration(tl);
  const args: string[] = ['-y', '-hide_banner', '-loglevel', 'error'];
  const graph: string[] = [];
  let inputIdx = 0;
  const addInput = (opts: string[], file: string) => {
    args.push(...opts, '-i', file);
    return inputIdx++;
  };
  const mediaFor = (kind: 'source' | 'asset', assetId?: string) => {
    if (kind === 'source') {
      if (!source) throw new Error('Timeline uses the source video but it is not available');
      return { path: source.path, hasAudio: source.hasAudio, hasAlpha: false, kind: 'video' as const };
    }
    const a = assetId ? assets[assetId] : undefined;
    if (!a) throw new Error(`Missing vault asset ${assetId}`);
    return a;
  };
  const videoDecoder = (m: { hasAlpha: boolean; path: string }) =>
    m.hasAlpha && m.path.endsWith('.webm') ? ['-c:v', 'libvpx-vp9'] : [];

  // canvas: 16:9 (or any) source -> 1080x1920
  const canvasChain = (inLabel: string, id: string) => {
    const c = tl.canvas;
    let input='['+inLabel+']';
    if(c.trim){
      const {edge,percent}=c.trim;
      const horizontal=edge==='left'||edge==='right';
      const cut='2*ceil('+(horizontal?'iw':'ih')+'*'+percent+'/200)';
      input+='crop='+(horizontal?'iw-'+cut:'iw')+':'+(horizontal?'ih':'ih-'+cut)+
        ':'+(edge==='left'?cut:'0')+':'+(edge==='top'?cut:'0')+',';
    }
    if (c.mode === 'fill') {
      return `${input}scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H}:x='(iw-${W})*${f(c.fillX)}':y='(ih-${H})/2',setsar=1[${id}]`;
    }
    const fgW = Math.round(W * c.fgScale);
    const sigma = Math.max(0.1, c.blur / 2);
    return (
      `${input}split=2[${id}a][${id}b];` +
      // heavy blur looks the same at quarter resolution and is ~16x cheaper
      `[${id}a]scale=${2*Math.ceil(W/8)}:${2*Math.ceil(H/8)}:force_original_aspect_ratio=increase,crop=${2*Math.ceil(W/8)}:${2*Math.ceil(H/8)},` +
      `gblur=sigma=${f(Math.max(0.1, sigma / 4), 2)},scale=${W}:${H}:flags=bilinear,` +
      `colorchannelmixer=rr=${f(c.dim, 3)}:gg=${f(c.dim, 3)}:bb=${f(c.dim, 3)}[${id}bg];` +
      `[${id}b]scale=${fgW}:${H}:force_original_aspect_ratio=decrease,setsar=1[${id}fg];` +
      `[${id}bg][${id}fg]overlay=x='(W-w)/2':y='H*${f(c.fgY)}-h/2',setsar=1[${id}]`
    );
  };

  // 1) V1 + A1: base segments, concatenated (ripple)
  const concatInputs: string[] = [];
  const cuts = tl.base.map((s,i) => {
    const prev = tl.base[i-1];
    if (!prev || prev.endSpeed || s.endSpeed || prev.kind==='freeze' || s.kind==='freeze') return 0;
    return Math.max(-Math.min(segmentDuration(prev)*0.49,Math.max(0,s.srcIn)/s.speed),
      Math.min(s.audioCut || 0,segmentDuration(s)*0.49));
  });
  const separate = cuts.some(Boolean);
  tl.base.forEach((seg, i) => {
    const dur = segmentDuration(seg);
    const shift = cuts[i], endShift = cuts[i+1] || 0;
    const audioDur = dur + endShift - shift;
    const vRaw = `b${i}raw`;
    const vOut = `b${i}v`;
    const aOut = `b${i}a`;
    if (seg.kind === 'freeze') {
      const m = mediaFor(seg.freezeOf || 'source', seg.assetId);
      const k = addInput([...videoDecoder(m), '-ss', f(seg.srcIn, 3), '-t', '0.5'], m.path);
      graph.push(
        `[${k}:v]trim=end_frame=1,setpts=PTS-STARTPTS,fps=${FPS},tpad=stop_mode=clone:stop_duration=${f(dur, 3)},trim=duration=${f(dur, 3)},setpts=PTS-STARTPTS[${vRaw}]`
      );
      graph.push(`anullsrc=r=48000:cl=stereo,atrim=duration=${f(audioDur, 5)}[${aOut}]`);
    } else {
      const m = mediaFor(seg.kind === 'asset' ? 'asset' : 'source', seg.assetId);
      const len = Math.max(0.05, seg.srcOut - seg.srcIn);
      const isStill = m.kind === 'image';
      const k = isStill
        ? addInput(['-loop', '1', '-framerate', String(FPS), '-t', f(len, 3)], m.path)
        : addInput([...videoDecoder(m), ...(m.kind === 'gif' ? ['-ignore_loop', '0'] : []), '-ss', f(seg.srcIn, 3), '-t', f(len, 3)], m.path);
      // Linear speed in timeline time. Invert the integral to map source timestamps.
      const slope=((seg.endSpeed??seg.speed)-seg.speed)/dur;
      const x='((PTS-STARTPTS)*TB)';
      const pts=Math.abs(slope)<1e-10?'(PTS-STARTPTS)/'+f(seg.speed,6):
        `2*${x}/(${seg.speed}+sqrt(max(0,${seg.speed**2}+2*(${slope})*${x})))/TB`;
      graph.push(
        `[${k}:v]setpts='${pts}',${tl.output?.flow && Math.min(seg.speed,seg.endSpeed??seg.speed)<1 && dur>0.5 ? 'tpad=stop_mode=clone:stop_duration=0.2,minterpolate=mi_mode=mci:fps='+FPS+',' : tl.output?.blend && Math.min(seg.speed,seg.endSpeed??seg.speed)<1 ? 'framerate=fps='+FPS+',' : ''}fps=${FPS},trim=duration=${f(dur, 3)},setpts=PTS-STARTPTS[${vRaw}]`
      );
      if (m.hasAudio && !seg.muted) {
        const audioK = shift || endShift
          ? addInput(['-ss', f(Math.max(0,seg.srcIn+shift*seg.speed), 5), '-t', f(audioDur*seg.speed,5)], m.path)
          : k;
        const tempo = seg.endSpeed && params.scratch && Math.abs(slope)>1e-10 ? (() => {
          const file=path.join(params.scratch!,'speed'+i+'.txt');
          const instructions:string[]=[];
          // Two stages keep the tempo of each stage within FFmpeg's supported range.
          for(let t=0;t<dur;t+=Math.max(0.02,dur/30000)){
            const input=t*seg.speed+slope*t*t/2;
            const rate=Math.sqrt(seg.speed+slope*t);
            instructions.push(`${input.toFixed(6)} atempo@first${i} tempo ${rate},atempo@second${i} tempo ${rate};`);
          }
          fs.writeFileSync(file,instructions.join('\n'));
          return [`asendcmd=f='${file}'`,`atempo@first${i}=${Math.sqrt(seg.speed)}`,`atempo@second${i}=${Math.sqrt(seg.speed)}`];
        })() : seg.preservePitch
          ? atempoChain(seg.speed)
          : Math.abs(seg.speed - 1) > 1e-3
          ? [`asetrate=${Math.round(48000 * seg.speed)}`, 'aresample=48000']
          : [];
        graph.push(
          `[${audioK}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,asetpts=PTS-STARTPTS${
            tempo.length ? ',' + tempo.join(',') : ''
          },apad,atrim=duration=${f(audioDur, 5)}${
            seg.repairOffset != null && audioDur > 0.018
              ? `,afade=t=in:d=0.004,afade=t=out:st=${f(audioDur-0.006,5)}:d=0.006` : ''
          }[${aOut}]`
        );
      } else {
        graph.push(`anullsrc=r=48000:cl=stereo,atrim=duration=${f(audioDur, 5)}[${aOut}]`);
      }
    }
    const patch=tl.canvas.repair;
    let framed=vRaw;
    if(patch && source && (seg.kind==='source'||(seg.kind==='freeze'&&seg.freezeOf!=='asset'))){
      const {width:w,height:h}=source;
      const down=(v:number)=>2*Math.floor(v/2);
      const x=down(w*patch.x), y=down(h*patch.y);
      const width=Math.min(down(w),2*Math.ceil(w*(patch.x+patch.width)/2))-x;
      const height=Math.min(down(h),2*Math.ceil(h*(patch.y+patch.height)/2))-y;
      const from=y<h/2?y+height:y-height;
      framed='fixed'+i;
      graph.push('['+vRaw+']split[bgfix'+i+'][sample'+i+']');
      graph.push('['+'sample'+i+']crop='+width+':'+height+':'+x+':'+from+',vflip,gblur=sigma=6[patch'+i+']');
      graph.push('[bgfix'+i+'][patch'+i+']overlay='+x+':'+y+':shortest=1['+framed+']');
    }
    graph.push(canvasChain(framed, vOut));
    concatInputs.push(`[${vOut}][${aOut}]`);
  });
  if (separate) {
    graph.push(tl.base.map((_,i)=>`[b${i}v]`).join('')+`concat=n=${tl.base.length}:v=1:a=0[vbase0]`);
    graph.push(tl.base.map((_,i)=>`[b${i}a]`).join('')+`concat=n=${tl.base.length}:v=0:a=1[abase0]`);
  } else graph.push(`${concatInputs.join('')}concat=n=${tl.base.length}:v=1:a=1[vbase0][abase0]`);

  /**
   * Runs `apply` only on [s, e) of the video stream `cur` (split -> trim -> concat), so costly
   * filters (zoompan, RGB blends) don't touch the rest of the timeline. Inside the window the
   * stream's time starts at 0.
   */
  let windows = 0;
  const frame = 1 / FPS;
  const windowed = (cur: string, s0: number, e0: number, apply: (inLabel: string, outLabel: string) => void) => {
    const id = `w${windows++}`;
    const s = Math.max(0, Math.min(total, s0));
    const e = Math.max(s + frame, Math.min(total, e0));
    const pre = s > frame;
    const post = total - e > frame;
    const n = 1 + (pre ? 1 : 0) + (post ? 1 : 0);
    graph.push(`[${cur}]split=${n}${pre ? `[${id}p]` : ''}[${id}m]${post ? `[${id}n]` : ''}`);
    if (pre) graph.push(`[${id}p]trim=end=${f(s, 4)},setpts=PTS-STARTPTS,format=yuv420p[${id}pa]`);
    graph.push(`[${id}m]trim=start=${f(s, 4)}:end=${f(e, 4)},setpts=PTS-STARTPTS[${id}ma]`);
    if (post) graph.push(`[${id}n]trim=start=${f(e, 4)},setpts=PTS-STARTPTS,format=yuv420p[${id}na]`);
    apply(`${id}ma`, `${id}mb`);
    graph.push(
      `${pre ? `[${id}pa]` : ''}[${id}mb]${post ? `[${id}na]` : ''}concat=n=${n}:v=1:a=0,setsar=1[${id}o]`
    );
    return `${id}o`;
  };

  let vCur = 'vbase0';

  // 1b) transitions on V1 cuts (rendered only around each cut)
  {
    let at = 0;
    tl.base.forEach((seg, i) => {
      if (i > 0 && seg.transitionIn && seg.transitionIn !== 'none') {
        const [pre, post] = TRANSITION_SPAN;
        const D = pre + post;
        const peak = `max(0,1-abs(t-${f(pre, 3)})/${f(D / 1.6, 3)})`;
        const kind = seg.transitionIn;
        // Hold the last outgoing picture so the dissolve needs no additional source handles.
        if(kind==='dissolve'||kind==='wipe'){
          const span=Math.min(0.35,segmentDuration(seg));
          const start=Math.max(0,Math.round(at*FPS)-1);
          const alpha=`clip((T-${f(at,5)})/${f(span,5)},0,1)`;
          const expr=kind==='wipe'?`if(lt(X,W*${alpha}),A,B)`:`B*(1-${alpha})+A*${alpha}`;
          graph.push(`[${vCur}]format=yuv420p,split=2[live${i}][tail${i}]`);
          graph.push(`[tail${i}]trim=start_frame=${start}:end_frame=${start+1},setpts=PTS-STARTPTS,tpad=start_mode=clone:start=${start}:stop_mode=clone:stop=${Math.ceil(span*FPS)+2}[hold${i}]`);
          graph.push(`[live${i}][hold${i}]blend=all_expr='${expr}':enable='between(t,${f(at,5)},${f(at+span,5)})':eof_action=pass[fade${i}]`);
          vCur='fade'+i;
          at+=segmentDuration(seg);
          return;
        }
        vCur = windowed(vCur, at - pre, at + post, (inL, outL) => {
          if (kind === 'flash') {
            graph.push(`[${inL}]eq=brightness='0.85*${peak}':eval=frame,format=yuv420p[${outL}]`);
          } else if (kind === 'zoom') {
            graph.push(
              `[${inL}]zoompan=z='1+0.4*max(0,1-abs(it-${f(pre, 3)})/${f(D / 1.6, 3)})':x='iw/2-iw/zoom/2':y='ih/2-ih/zoom/2':d=1:s=${W}x${H}:fps=${FPS},format=yuv420p,setsar=1[${outL}]`
            );
          } else if (kind === 'whip') {
            graph.push(`[${inL}]gblur=sigma=38:sigmaV=0.01,format=yuv420p[${outL}]`);
          } else {
            graph.push(`[${inL}]rgbashift=rh=-14:bh=14:gv=6,noise=alls=28:allf=t,format=yuv420p[${outL}]`);
          }
        });
      }
      at += segmentDuration(seg);
    });
  }

  // 2) camera: punch zoom + shake, only inside the regions where the camera moves
  if (tl.camera.length > 0) {
    const keys = [...tl.camera].sort((a, b) => a.t - b.t);
    const regions: Array<[number, number]> = [];
    let regionStart: number | null = null;
    keys.forEach((k, i) => {
      const active = k.scale > 1.001 || k.shake > 0;
      if (active && regionStart === null) regionStart = Math.max(0, (keys[i - 1]?.t ?? k.t) - 0.02);
      const nextActive = keys[i + 1] && (keys[i + 1].scale > 1.001 || keys[i + 1].shake > 0);
      if (regionStart !== null && !active && !nextActive) {
        regions.push([regionStart, k.t + 0.45]);
        regionStart = null;
      }
    });
    if (regionStart !== null) regions.push([regionStart, total]);
    for (const [rs, re] of regions) {
      const local = keys.map((k) => ({ ...k, t: k.t - rs }));
      const z = piecewise(local.map((k) => ({ t: k.t, v: k.scale })), 'it');
      const cx = piecewise(local.map((k) => ({ t: k.t, v: k.x })), 'it');
      const cy = piecewise(local.map((k) => ({ t: k.t, v: k.y })), 'it');
      // shake: amplitude decays over 0.4 s after each key
      const amp = piecewise(
        local.flatMap((k, i) => {
          const next = local[i + 1]?.t ?? k.t + 0.4;
          return [
            { t: k.t, v: k.shake },
            { t: Math.min(next, k.t + 0.4), v: 0 },
          ];
        }),
        'it'
      );
      vCur = windowed(vCur, rs, re, (inL, outL) => {
        graph.push(
          `[${inL}]zoompan=z='max(1,${z})':` +
            `x='max(0,min(iw-iw/zoom,${cx}*iw-iw/zoom/2+(${amp})*sin(it*93)))':` +
            `y='max(0,min(ih-ih/zoom,${cy}*ih-ih/zoom/2+(${amp})*cos(it*71)))':` +
            `d=1:s=${W}x${H}:fps=${FPS},format=yuv420p,setsar=1[${outL}]`
        );
      });
    }
  }

  // 3) overlays V2..V4 (higher track on top)
  const overlays = [...tl.overlays]
    .filter((o) => o.end > o.start && o.start < total)
    .sort((a, b) => a.track - b.track || a.start - b.start);
  overlays.forEach((o, i) => {
    const m = assets[o.assetId];
    if (!m || m.kind === 'audio') return;
    const dur = Math.min(o.end, total) - o.start;
    const k =
      m.kind === 'image'
        ? addInput(['-loop', '1', '-framerate', String(FPS), '-t', f(dur + 0.1, 3)], m.path)
        : addInput(
            [...videoDecoder(m), ...(m.kind === 'gif' ? ['-ignore_loop', '0'] : ['-stream_loop', '-1']), '-ss', f(o.assetIn, 3), '-t', f(dur + 0.1, 3)],
            m.path
          );
    // normal overlays run on the timeline clock; blended ones inside their own window
    const offset = o.blend === 'normal' ? o.start : 0;
    const keys = expandEasing(o.keyframes).map((kf) => ({ ...kf, t: kf.t + offset }));
    // base size: full-frame items cover the canvas, others are 60% of the canvas width
    const aspect = m.width > 0 && m.height > 0 ? m.width / m.height : 1;
    let baseW: number;
    let baseH: number;
    if (o.fullFrame) {
      if (aspect > W / H) {
        baseH = H;
        baseW = H * aspect;
      } else {
        baseW = W;
        baseH = W / aspect;
      }
    } else {
      baseW = W * 0.6;
      baseH = baseW / aspect;
    }
    const sExpr = piecewise(keys.map((kf) => ({ t: kf.t, v: kf.scale })));
    const xExpr = piecewise(keys.map((kf) => ({ t: kf.t, v: kf.x })));
    const yExpr = piecewise(keys.map((kf) => ({ t: kf.t, v: kf.y })));
    const rExpr = piecewise(keys.map((kf) => ({ t: kf.t, v: kf.rotation })));
    // geq names its time variable T
    const oExpr = piecewise(keys.map((kf) => ({ t: kf.t, v: kf.opacity })), 'T');
    const hasRotation = keys.some((kf) => Math.abs(kf.rotation) > 0.01);
    const opacityConst = keys.every((kf) => Math.abs(kf.opacity - keys[0].opacity) < 1e-3);

    const chain: string[] = [`setpts=PTS-STARTPTS+${f(offset, 3)}/TB`, `fps=${FPS}`, 'format=rgba'];
    if (o.chroma?.enabled) {
      chain.push(
        `chromakey=color=${hexToFfmpeg(o.chroma.color)}:similarity=${f(Math.max(0.01, o.chroma.similarity * 0.5), 3)}:blend=${f(o.chroma.smoothness * 0.3, 3)}`
      );
      if (o.chroma.spill > 0) {
        const g = parseInt(o.chroma.color.slice(3, 5), 16);
        const b = parseInt(o.chroma.color.slice(5, 7), 16);
        chain.push(`despill=type=${b > g ? 'blue' : 'green'}:mix=${f(o.chroma.spill, 3)}:expand=0`);
        chain.push('format=rgba');
      }
    }
    // Order matters: fixed-size filters (rotate sizes its canvas once, from the first frame) run
    // before the per-frame animated scale, so a sticker that pops in from 15% isn't cropped.
    const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);
    chain.push(`scale=${even(baseW)}:${even(baseH)}`);
    if(o.mask){
      const inside=o.mask==='ellipse'?'lte(pow((X/W-0.5)*2,2)+pow((Y/H-0.5)*2,2),1)':'between(X/W,0.1,0.9)*between(Y/H,0.1,0.9)';
      chain.push(`format=gbrap,geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='alpha(X,Y)*${inside}'`);
    }
    let layer=`[${k}:v]`;
    if(o.roto && params.scratch){
      const matte=addInput([],path.join(params.scratch,'mask'+tl.overlays.indexOf(o)+'.mkv'));
      graph.push(layer+chain.join(',')+`,format=rgba,split[rgba${i}][alpha${i}]`);
      graph.push(`[alpha${i}]alphaextract[ao${i}]`);
      graph.push(`[${matte}:v]setpts=PTS-STARTPTS+${f(offset,3)}/TB,scale=${even(baseW)}:${even(baseH)},format=gray[am${i}]`);
      graph.push(`[ao${i}][am${i}]blend=all_mode=multiply[ma${i}]`);
      graph.push(`[rgba${i}][ma${i}]alphamerge[masked${i}]`);
      layer=`[masked${i}]`;chain.length=0;
    }
    if (hasRotation) {
      chain.push(`rotate=a='(${rExpr})*PI/180':c=none:ow='hypot(iw,ih)':oh='hypot(iw,ih)'`);
    }
    if (opacityConst) {
      if (keys[0].opacity < 0.999) chain.push(`colorchannelmixer=aa=${f(keys[0].opacity, 3)}`);
    } else {
      chain.push(`geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='alpha(X,Y)*clip(${oExpr},0,1)'`);
    }
    chain.push(`scale=w='max(2,trunc(iw*(${sExpr})/2)*2)':h='max(2,trunc(ih*(${sExpr})/2)*2)':eval=frame`);
    graph.push(`${layer}${chain.join(',')}[ov${i}]`);

    const enable = `between(t,${f(o.start, 3)},${f(o.start + dur, 3)})`;
    const pos = `x='${xExpr}*W-w/2':y='${yExpr}*H-h/2'`;
    if (o.blend === 'normal') {
      graph.push(`[${vCur}][ov${i}]overlay=${pos}:eval=frame:eof_action=pass:enable='${enable}'[vo${i}]`);
      vCur = `vo${i}`;
    } else {
      // place the layer on a neutral canvas, then blend it with the frame — only in its window
      const neutral = o.blend === 'multiply' ? 'white' : o.blend === 'overlay' ? 'gray' : 'black';
      vCur = windowed(vCur, o.start, o.start + dur, (inL, outL) => {
        graph.push(`color=c=${neutral}:s=${W}x${H}:r=${FPS}:d=${f(dur + 0.2, 3)},format=rgba[nc${i}]`);
        graph.push(`[nc${i}][ov${i}]overlay=${pos}:eval=frame:eof_action=pass,format=gbrp[lay${i}]`);
        graph.push(`[${inL}]format=gbrp[bs${i}]`);
        graph.push(`[bs${i}][lay${i}]blend=all_mode=${o.blend}:shortest=1,format=yuv420p[${outL}]`);
      });
    }
  });

  // 4) audio: A1 (base) ducked under A2..A4, SFX normalised to -3 dBFS peak
  const sfx = (params.delivery==='a1'?[]:[...tl.audio]).filter((a) => a.end > a.start && a.start < total && assets[a.assetId]?.hasAudio);
  let aBase = 'abase0';
  const gainLin = Math.pow(10, tl.baseAudio.gainDb / 20);
  if (tl.baseAudio.duck && sfx.length > 0) {
    const g = Math.pow(10, tl.baseAudio.duckDb / 20);
    // duck amount 0..1 with 80 ms attack / 150 ms release around each SFX
    const ramps = sfx.map((a) => {
      const s = f(a.start, 3);
      const e = f(Math.min(a.end, total), 3);
      return `clip(min((t-${s}+0.08)/0.08,(${e}+0.15-t)/0.15),0,1)`;
    });
    const maxTree = (lo: number, hi: number): string =>
      hi - lo === 1 ? ramps[lo] : `max(${maxTree(lo, (lo + hi) >> 1)},${maxTree((lo + hi) >> 1, hi)})`;
    graph.push(
      `[${aBase}]volume=volume='${f(gainLin)}*(1-${f(1 - g)}*${maxTree(0, ramps.length)})':eval=frame[aduck]`
    );
    aBase = 'aduck';
  } else if (Math.abs(tl.baseAudio.gainDb) > 0.01) {
    graph.push(`[${aBase}]volume=${f(gainLin)}[again]`);
    aBase = 'again';
  }
  if (params.delivery==='fx') {
    graph.push(`[${aBase}]volume=0[mutedBase]`);
    aBase='mutedBase';
  }
  const mixLabels = [`[${aBase}]`];
  sfx.forEach((a, i) => {
    const m = assets[a.assetId];
    const dur = Math.min(a.end, total) - a.start;
    const k = addInput(['-ss', f(a.assetIn, 3), '-t', f(dur, 3)], m.path);
    const normDb = -3 - (Number.isFinite(m.peakDb) ? m.peakDb : -3) + a.gainDb;
    const automation=a.levels?.length ? `volume='pow(10,(${piecewise(a.levels)})/20)':eval=frame,`:'';
    const delayMs = Math.round(a.start * 1000);
    graph.push(
      `[${k}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,asetpts=PTS-STARTPTS,` +
        `volume=${f(normDb, 2)}dB,${automation}adelay=${delayMs}|${delayMs},apad,atrim=duration=${f(total, 3)}[sfx${i}]`
    );
    mixLabels.push(`[sfx${i}]`);
  });
  if (mixLabels.length > 1) {
    graph.push(`${mixLabels.join('')}amix=inputs=${mixLabels.length}:normalize=0:duration=first[premix]`);
  } else {
    graph.push(`[${aBase}]anull[premix]`);
  }
  // Finish the composite before drawing the titles. Keep the uncaptioned master identical.
  const c = tl.color, mix = tl.mix, out = tl.output;
  const vf: string[] = [], af: string[] = [];
  if (c) {
    if (c.exposure || c.contrast!==1 || c.warmth) {
      const g = 2**c.exposure;
      const lut = (m:number) => `'clip((val*${f(g*m)}-128)*${f(c.contrast)}+128,0,255)'`;
      vf.push(`format=gbrp,lutrgb=r=${lut(1+c.warmth*0.25)}:g=${lut(1)}:b=${lut(1-c.warmth*0.25)},format=yuv444p`);
    }
    if (c.hue || c.saturation!==1) vf.push(`hue=h=${f(c.hue)}:s=${f(c.saturation)}`);
  }
  if(params.lutPath) vf.push(`lut3d=file='${params.lutPath}':interp=tetrahedral`);
  if(out?.rec709) vf.push('scale=iw:ih:out_color_matrix=bt709:out_range=tv,setsar=1');
  if (mix) {
    if (mix.denoise) af.push('afftdn=nf=-25');
    if (mix.bass) af.push('bass=g='+f(mix.bass));
    if (mix.treble) af.push('treble=g='+f(mix.treble));
    if (mix.compressor) af.push('acompressor=threshold=0.125:ratio=3:attack=12:release=150');
    if (mix.lufs<=-5) af.push('loudnorm=I='+f(mix.lufs)+':TP=-1.5:LRA=11,aresample=48000');
    if (mix.volume) af.push('volume='+f(mix.volume)+'dB');
    af.push('alimiter=limit=0.96:level=false:latency=true');
  }
  if(out?.fadeIn) vf.push('fade=t=in:st=0:d='+f(Math.min(total,out.fadeIn)));
  if(out?.fadeOut) vf.push('fade=t=out:st='+f(Math.max(0,total-out.fadeOut))+':d='+f(Math.min(total,out.fadeOut)));
  if(vf.length) { graph.push(`[${vCur}]${vf.join(',')}[graded]`); vCur='graded'; }
  graph.push(`[premix]${af.length?af.join(','):'anull'}[aout]`);
  // 5) captions on top (same pass), optional caption-free second output
  const cues = tl.captions
    .filter((c) => c.text && c.endSec > c.startSec && c.startSec < total)
    .map((c) => ({ ...c, endSec: Math.min(c.endSec, total) }));
  const cards = params.captionCards && params.captionCards.length === cues.length ? params.captionCards : [];
  let audioMain = 'aout';
  let cleanLabels: [string, string] | null = null;
  if (params.cleanOutPath) {
    graph.push(`[${vCur}]split=2[vpre][vclean0]`, `[vclean0]format=yuv420p[vclean]`, `[aout]asplit=2[aoutm][aclean]`);
    vCur = 'vpre';
    audioMain = 'aoutm';
    cleanLabels = ['vclean', 'aclean'];
  }
  if (cards.length > 0) {
    const first = inputIdx;
    args.push(...captionInputArgs(cues, cards, FPS));
    inputIdx += cards.length;
    graph.push(...captionChains(cues, (i) => first + i, vCur, 'vcap'));
    vCur = 'vcap';
  }
  graph.push(`[${vCur}]format=${params.delivery==='hevc'?'yuv420p10le':params.delivery==='prores'?'yuv422p10le':params.delivery==='dnxhr'?'yuv422p':'yuv420p'}[vout]`);

  const t = f(total, 3);
  const delivery=params.delivery;
  const stem=delivery==='a1'||delivery==='fx';
  if(stem) graph.push('[vout]nullsink');
  const encoder = (enc:string[]) => {
    if(delivery==='prores') return ['-r',String(FPS),'-c:v','prores_ks','-profile:v','3','-pix_fmt','yuv422p10le'];
    if(delivery==='dnxhr') return ['-r',String(FPS),'-c:v','dnxhd','-profile:v','dnxhr_hq','-pix_fmt','yuv422p'];
    if(delivery==='hevc') return ['-r',String(FPS),'-c:v','libx265','-tag:v','hvc1','-preset','fast','-crf','22','-pix_fmt','yuv420p10le'];
    if(!out || out.rate==='auto') return enc;
    const rate = out.mbps+'M';
    return ['-r', String(FPS), '-c:v','libx264','-preset','veryfast','-pix_fmt','yuv420p','-b:v',rate,
      '-maxrate',out.rate==='cbr'?rate:out.mbps*2+'M','-bufsize',out.mbps*2+'M',
      ...(out.rate==='cbr'?['-minrate',rate,'-x264-params','nal-hrd=cbr']:[])];
  };
  const outputArgs = (enc: string[], v: string, a: string, file: string) => stem
    ? ['-map',`[${a}]`,'-c:a','pcm_s24le','-ar','48000','-t',t,file] : [
    '-map', `[${v}]`, '-map', `[${a}]`, ...encoder(enc),
    ...(out?.rec709?['-colorspace','bt709','-color_primaries','bt709','-color_trc','bt709','-color_range','tv']:[]),
    ...(delivery==='prores'||delivery==='dnxhr'?['-c:a','pcm_s24le']:['-c:a','aac','-b:a','192k']),
    '-t', t, ...(delivery==='mkv'?[]:['-movflags','+faststart']), file,
  ];
  return {
    durationSec: total,
    build: (enc) => [
      ...args,
      '-filter_complex',
      graph.join(';'),
      ...outputArgs(enc, 'vout', audioMain, params.outPath),
      ...(cleanLabels ? outputArgs(enc, cleanLabels[0], cleanLabels[1], params.cleanOutPath!) : []),
    ],
  };
}

/** Renders a timeline (captions included, one pass) to `outPath`. Reports 0..1 progress. */
export async function renderTimeline(params: {
  timeline: Timeline;
  source: { path: string; width: number; height: number; hasAudio: boolean } | null;
  assets: Record<string, MediaRef>;
  delivery?: 'hevc'|'prores'|'mkv'|'dnxhr'|'a1'|'fx';
  outPath: string;
  cleanOutPath?: string;
  onProgress?: (p: number) => void;
}): Promise<{ durationSec: number }> {
  const work = `${params.outPath}.timeline.${process.pid}${path.extname(params.outPath)}`;
  const cleanWork = params.cleanOutPath ? `${params.cleanOutPath}.timeline.${process.pid}.mp4` : undefined;
  const scratch = process.env.KLIPFORGE_SCRATCH || os.tmpdir();
  fs.mkdirSync(scratch,{recursive:true});
  const cardDir = fs.mkdtempSync(path.join(scratch, 'kf-tl-cards-'));
  try {
    const total = timelineDuration(params.timeline);
    const cues = params.timeline.captions
      .filter((c) => c.text && c.endSec > c.startSec && c.startSec < total)
      .map((c) => ({ ...c, endSec: Math.min(c.endSec, total) }));
    const cards = (await renderCaptionCards(cues, params.timeline.width, cardDir)) || [];
    params.onProgress?.(0.08);
    const masks=params.timeline.overlays.flatMap((o,index)=>o.roto&&o.start<total&&o.end>o.start?[{
      ...o.roto,fps:params.timeline.fps,duration:Math.min(total,o.end)-o.start,output:path.join(cardDir,'mask'+index+'.mkv')
    }]:[]);
    if(masks.length){
      const spec=path.join(cardDir,'masks.json');fs.writeFileSync(spec,JSON.stringify(masks));
      await promisify(execFile)(fs.existsSync('/usr/local/bin/python3')?'/usr/local/bin/python3':'python3',
        [path.resolve(__dirname,'../../scripts/roto.py'),spec,fs.existsSync('/usr/local/bin/ffmpeg')?'/usr/local/bin/ffmpeg':'ffmpeg']);
    }
    let lutPath:string|undefined;
    if(params.timeline.lut){
      if(!validCube(params.timeline.lut.cube))throw Error('Invalid LUT');
      lutPath=path.join(cardDir,'grade.cube');
      fs.writeFileSync(lutPath,params.timeline.lut.cube);
    }
    const plan = buildTimelineRender({ ...params, scratch:cardDir, lutPath, outPath: work, cleanOutPath: cleanWork, captionCards: cards });
    await runFfmpegEncode((enc)=>{
      const args=plan.build(enc), i=args.indexOf('-filter_complex');
      if(i>=0 && args[i+1].length>32000){
        const script=path.join(cardDir,'filters.txt');
        fs.writeFileSync(script,args[i+1]);
        args.splice(i,2,'-filter_complex_script',script);
      }
      return args;
    }, { fps: params.timeline.fps, timeoutMs: Math.min(2147483647, Math.round(Math.max(300000, plan.durationSec * 30000))) });
    if (!fs.existsSync(work) || fs.statSync(work).size < 4096) throw new Error('Timeline render produced no video');
    params.onProgress?.(0.97);
    fs.renameSync(work, params.outPath);
    if (cleanWork && params.cleanOutPath && fs.existsSync(cleanWork)) fs.renameSync(cleanWork, params.cleanOutPath);
    return { durationSec: plan.durationSec };
  } finally {
    for (const f of [work, cleanWork]) if (f && fs.existsSync(f)) fs.unlinkSync(f);
    fs.rmSync(cardDir, { recursive: true, force: true });
  }
}


// =============================================================================================
// Timeline operations (mirror the editor's) + one-click "Meme it" auto-edit
// =============================================================================================
const newId = (p: string) => `${p}_${Math.random().toString(36).slice(2, 10)}`;

function locateBase(tl: Timeline, T: number) {
  let start = 0;
  for (let i = 0; i < tl.base.length; i++) {
    const d = segmentDuration(tl.base[i]);
    if (T < start + d || i === tl.base.length - 1) return { i, start, local: Math.max(0, Math.min(d, T - start)) };
    start += d;
  }
  return { i: 0, start: 0, local: 0 };
}

export function splitBaseAt(tl: Timeline, T: number): { tl: Timeline; at: number } {
  const loc = locateBase(tl, T);
  const s = tl.base[loc.i];
  const d = segmentDuration(s);
  if (loc.local < 0.04) return { tl, at: loc.i };
  if (d - loc.local < 0.04) return { tl, at: loc.i + 1 };
  const a: BaseSegment =
    s.kind === 'freeze' ? { ...s, freezeDur: loc.local } : { ...s, srcOut: s.srcIn + loc.local * s.speed };
  const b: BaseSegment =
    s.kind === 'freeze'
      ? { ...s, id: newId('seg'), freezeDur: d - loc.local, audioCut: undefined, transitionIn: undefined }
      : { ...s, id: newId('seg'), srcIn: s.srcIn + loc.local * s.speed, audioCut: undefined, transitionIn: undefined };
  const base = [...tl.base];
  base.splice(loc.i, 1, a, b);
  return { tl: { ...tl, base }, at: loc.i + 1 };
}

export function rippleFrom(tl: Timeline, T: number, dt: number): Timeline {
  const after = (t: number) => t >= T - 1e-3;
  return {
    ...tl,
    overlays: tl.overlays.map((o) => (after(o.start) ? { ...o, start: o.start + dt, end: o.end + dt } : o)),
    audio: tl.audio.map((a) => (after(a.start) ? { ...a, start: a.start + dt, end: a.end + dt } : a)),
    captions: tl.captions.map((c) => (after(c.startSec) ? { ...c, startSec: c.startSec + dt, endSec: c.endSec + dt } : c)),
    camera: tl.camera.map((k) => (after(k.t) ? { ...k, t: k.t + dt } : k)),
  };
}

export function insertBaseAt(tl: Timeline, T: number, seg: BaseSegment): Timeline {
  const { tl: split, at } = splitBaseAt(tl, T);
  const base = [...split.base];
  base.splice(at, 0, seg);
  return rippleFrom({ ...split, base }, T, segmentDuration(seg));
}

/** Vault lookup by starter-pack name (case-insensitive substring). */
export type AssetFinder = (name: string) => { id: string; durationSec: number } | null;

const STICKER_FOR: Record<string, string> = {
  opener: 'Fire',
  go_ahead: 'Fire',
  equaliser: 'Skull',
  extends_lead: 'GOAT',
  pulls_back: 'Clown',
};

/**
 * One-click auto-edit of a goal clip:
 *   flash + punch zoom on the finish -> freeze with a bass boom and a situation sticker ->
 *   whoosh into a 0.5x instant replay of the build-up -> crowd roar (air horn when late).
 * `tl` should be the clip's default (unedited) timeline; `goal.offsetSec` is the goal moment.
 */
export function memeItTimeline(
  tl: Timeline,
  goal: { offsetSec: number; situation?: string; late?: boolean },
  find: AssetFinder
): Timeline {
  const total0 = timelineDuration(tl);
  const g = Math.max(2.6, Math.min(total0 - 1, goal.offsetSec));
  const src0 = tl.base[0];
  const srcAt = (t: number) => src0.srcIn + t; // default timeline: 1:1 with the source
  let next: Timeline = { ...tl, overlays: [...tl.overlays], audio: [...tl.audio], camera: [] };

  // 1) punch zoom into the finish
  next.camera = [
    { t: g - 0.7, scale: 1, x: 0.5, y: 0.5, shake: 0 },
    { t: g - 0.6, scale: 1.7, x: 0.5, y: 0.5, shake: 16 },
    { t: g + 0.05, scale: 1.7, x: 0.5, y: 0.5, shake: 0 },
  ];

  // 2) freeze on the goal with a flash, boom and a sticker
  const freezeAt = g + 0.1;
  const freezeDur = 1.2;
  next = insertBaseAt(next, freezeAt, {
    id: newId('frz'),
    kind: 'freeze',
    freezeOf: 'source',
    srcIn: srcAt(freezeAt),
    srcOut: srcAt(freezeAt),
    freezeDur,
    speed: 1,
    preservePitch: true,
    transitionIn: 'flash',
  });
  next.camera.push({ t: freezeAt + freezeDur, scale: 1.7, x: 0.5, y: 0.5, shake: 0 }, { t: freezeAt + freezeDur + 0.05, scale: 1, x: 0.5, y: 0.5, shake: 0 });
  const boom = find('Bass Boom');
  if (boom) next.audio.push({ id: newId('au'), track: 2, assetId: boom.id, start: freezeAt, end: freezeAt + Math.min(1.8, boom.durationSec), assetIn: 0, gainDb: 0 });
  const sticker = find(goal.late ? 'Crying laughing' : STICKER_FOR[goal.situation || 'opener'] || 'Fire');
  if (sticker) {
    next.overlays.push({
      id: newId('ov'),
      track: 2,
      assetId: sticker.id,
      start: freezeAt,
      end: freezeAt + freezeDur,
      assetIn: 0,
      blend: 'normal',
      keyframes: [
        { t: 0, x: 0.5, y: 0.62, scale: 0.15, rotation: -20, opacity: 0, ease: 'easeOut' },
        { t: 0.25, x: 0.5, y: 0.62, scale: 0.6, rotation: 8, opacity: 1, ease: 'easeInOut' },
        { t: freezeDur - 0.15, x: 0.5, y: 0.6, scale: 0.65, rotation: -6, opacity: 1, ease: 'easeOut' },
        { t: freezeDur, x: 0.5, y: 0.6, scale: 0.9, rotation: 0, opacity: 0 },
      ],
    });
  }

  // 3) whoosh into a 0.5x instant replay of the build-up
  const replayAt = freezeAt + freezeDur;
  const replayFrom = Math.max(0, g - 2.6);
  const replay: BaseSegment = {
    id: newId('rpl'),
    kind: 'source',
    srcIn: srcAt(replayFrom),
    srcOut: srcAt(g + 0.2),
    speed: 0.5,
    preservePitch: true,
    muted: true,
    transitionIn: 'whip',
  };
  next = insertBaseAt(next, replayAt, replay);
  const replayDur = segmentDuration(replay);
  const whoosh = find('Whoosh');
  if (whoosh) next.audio.push({ id: newId('au'), track: 3, assetId: whoosh.id, start: replayAt - 0.2, end: replayAt - 0.2 + whoosh.durationSec, assetIn: 0, gainDb: 0 });
  next.captions = [
    ...next.captions,
    { id: newId('cap'), text: 'INSTANT REPLAY 🔁', style: 'pill', color: '#dc2626', size: 0.05, startSec: replayAt + 0.1, endSec: replayAt + replayDur - 0.2, yFrac: 0.22, xFrac: 0.5, anim: 'pop' } as any,
  ];
  // the cut back to live play gets a zoom punch
  const after = locateBase(next, replayAt + replayDur + 0.01).i;
  if (next.base[after]) next.base[after] = { ...next.base[after], transitionIn: 'zoom' };

  // 4) crowd roar on the celebration (air horn for late drama)
  const celeb = replayAt + replayDur;
  const roar = find('Crowd Roar');
  if (roar) next.audio.push({ id: newId('au'), track: 2, assetId: roar.id, start: celeb, end: celeb + roar.durationSec, assetIn: 0, gainDb: -3 });
  const horn = goal.late ? find('Air Horn') : null;
  if (horn) next.audio.push({ id: newId('au'), track: 3, assetId: horn.id, start: celeb + 0.2, end: celeb + 0.2 + horn.durationSec, assetIn: 0, gainDb: -2 });

  const total = timelineDuration(next);
  next.overlays = next.overlays.filter((o) => o.start < total).map((o) => ({ ...o, end: Math.min(o.end, total) }));
  next.audio = next.audio.filter((a) => a.start < total).map((a) => ({ ...a, end: Math.min(a.end, total) }));
  next.captions = next.captions.filter((c) => c.startSec < total).map((c) => ({ ...c, endSec: Math.min(c.endSec, total) }));
  return next;
}


// ---- Gunfight "Meme it" (Fortnite / shooters) ------------------------------------------------
const FIGHT_LINES = {
  hooks: ['WATCH HIM COOK 👨‍🍳', '1v1 ME BRO? 😤', 'HE PEEKED THE WRONG GUY 👀', 'WAIT FOR THE SPRAY 🔫', 'BRO CHOSE VIOLENCE 😈'],
  headlines: ['HE WAS NOT READY 💀', 'ABSOLUTE LASER 🎯', 'BOX FIGHT DIFF 🏗️', 'COOKED HIM 🍳', 'BUILT DIFFERENT 🧱', 'NO SHOT 😱'],
  memes: [
    'Bro thought he had shield 💀',
    'Ping diff 📶',
    'Aim assist? Never heard of her 🎯',
    'He is not getting that dub 😭',
    'Controller player things 🎮',
    'Sent him back to the lobby 🚪',
    'Rent free in his head 🧠',
  ],
  stickers: ['Skull', 'Clown', 'GOAT', 'Fire'],
};

/**
 * One-click auto-edit of a gunfight clip around its peak moment (`peakOffset`, seconds into the clip):
 * crosshair punch zoom -> glitch freeze + record scratch / boom + sticker -> whip into a 0.5x replay ->
 * zoom back to live play with an air horn, plus hook / headline / meme captions.
 */
export function memeItFightTimeline(tl: Timeline, peakOffset: number, seed: number, find: AssetFinder): Timeline {
  const total0 = timelineDuration(tl);
  const p = Math.max(2.8, Math.min(total0 - 1.2, peakOffset));
  const src0 = tl.base[0];
  const srcAt = (t: number) => src0.srcIn + t;
  const pick = <T,>(list: T[], k: number) => list[Math.abs(seed + k) % list.length];
  let next: Timeline = { ...tl, overlays: [], audio: [], captions: [], camera: [] };

  // crosshair punch zoom (centre of the gameplay frame) with shake
  next.camera = [
    { t: p - 0.45, scale: 1, x: 0.5, y: tl.canvas.fgY, shake: 0 },
    { t: p - 0.38, scale: 2, x: 0.5, y: tl.canvas.fgY, shake: 22 },
    { t: p + 0.02, scale: 2, x: 0.5, y: tl.canvas.fgY, shake: 0 },
  ];
  const freezeAt = p + 0.05;
  const freezeDur = 0.9;
  next = insertBaseAt(next, freezeAt, {
    id: newId('frz'), kind: 'freeze', freezeOf: 'source', srcIn: srcAt(freezeAt), srcOut: srcAt(freezeAt),
    freezeDur, speed: 1, preservePitch: true, transitionIn: 'glitch',
  });
  next.camera.push(
    { t: freezeAt + freezeDur, scale: 2, x: 0.5, y: tl.canvas.fgY, shake: 0 },
    { t: freezeAt + freezeDur + 0.05, scale: 1, x: 0.5, y: 0.5, shake: 0 }
  );
  const scratch = find('Record Scratch');
  if (scratch) next.audio.push({ id: newId('au'), track: 2, assetId: scratch.id, start: freezeAt, end: freezeAt + Math.min(0.7, scratch.durationSec), assetIn: 0, gainDb: -2 });
  const boom = find('Bass Boom');
  if (boom) next.audio.push({ id: newId('au'), track: 3, assetId: boom.id, start: freezeAt + 0.05, end: freezeAt + 0.05 + Math.min(1.8, boom.durationSec), assetIn: 0, gainDb: 0 });
  const sticker = find(pick(FIGHT_LINES.stickers, 1));
  if (sticker) {
    next.overlays.push({
      id: newId('ov'), track: 2, assetId: sticker.id, start: freezeAt, end: freezeAt + freezeDur, assetIn: 0, blend: 'normal',
      keyframes: [
        { t: 0, x: 0.5, y: 0.66, scale: 0.15, rotation: -25, opacity: 0, ease: 'bounce' },
        { t: 0.35, x: 0.5, y: 0.66, scale: 0.55, rotation: 0, opacity: 1, ease: 'easeInOut' },
        { t: freezeDur, x: 0.5, y: 0.64, scale: 0.6, rotation: 8, opacity: 1 },
      ],
    });
  }
  // 0.5x replay of the fight
  const replayAt = freezeAt + freezeDur;
  const replay: BaseSegment = {
    id: newId('rpl'), kind: 'source', srcIn: srcAt(Math.max(0, p - 2.4)), srcOut: srcAt(p + 0.3),
    speed: 0.5, preservePitch: true, muted: true, transitionIn: 'whip',
  };
  next = insertBaseAt(next, replayAt, replay);
  const replayDur = segmentDuration(replay);
  const whoosh = find('Whoosh');
  if (whoosh) next.audio.push({ id: newId('au'), track: 2, assetId: whoosh.id, start: replayAt - 0.2, end: replayAt - 0.2 + whoosh.durationSec, assetIn: 0, gainDb: 0 });
  const back = locateBase(next, replayAt + replayDur + 0.01).i;
  if (next.base[back]) next.base[back] = { ...next.base[back], transitionIn: 'zoom' };
  const horn = find('Air Horn');
  if (horn) next.audio.push({ id: newId('au'), track: 3, assetId: horn.id, start: replayAt + replayDur, end: replayAt + replayDur + horn.durationSec, assetIn: 0, gainDb: -3 });

  const total = timelineDuration(next);
  const cap = (c: Partial<CaptionCue> & { text: string; startSec: number; endSec: number }) =>
    ({ id: newId('cap'), xFrac: 0.5, ...c, endSec: Math.min(c.endSec, total) } as CaptionCue);
  next.captions = [
    cap({ text: pick(FIGHT_LINES.hooks, 2), style: 'pill', color: '#7c3aed', size: 0.058, startSec: 0.2, endSec: Math.max(1.5, Math.min(3.4, p - 1)), yFrac: 0.16, anim: 'pop' }),
    cap({ text: pick(FIGHT_LINES.headlines, 3), style: 'impact', color: '#ffd60a', size: 0.11, startSec: freezeAt, endSec: replayAt + 0.3, yFrac: 0.4, anim: 'shake' }),
    cap({ text: 'REPLAY 🔁', style: 'pill', color: '#dc2626', size: 0.05, startSec: replayAt + 0.1, endSec: replayAt + replayDur - 0.2, yFrac: 0.22, anim: 'pop' }),
    cap({ text: pick(FIGHT_LINES.memes, 4), style: 'meme', size: 0.056, startSec: replayAt + replayDur + 0.2, endSec: total, yFrac: 0.74, anim: 'slide' }),
  ].filter((c) => c.endSec - c.startSec > 0.3);
  next.overlays = next.overlays.filter((o) => o.start < total).map((o) => ({ ...o, end: Math.min(o.end, total) }));
  next.audio = next.audio.filter((a) => a.start < total).map((a) => ({ ...a, end: Math.min(a.end, total) }));
  return next;
}
