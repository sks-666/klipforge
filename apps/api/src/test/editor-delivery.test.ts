import {describe,it,expect} from 'vitest';
import {defaultTimeline,timelineSchema,buildTimelineRender,Timeline} from '../services/timeline.service';

function sequence() {
  const t=defaultTimeline({srcIn:0,srcOut:2,captions:[]});
  t.base.push({...t.base[0],id:'next',srcIn:5,srcOut:7,audioCut:-0.5});
  return t;
}
function plan(t:Timeline){
  return buildTimelineRender({timeline:t,source:{path:'original.mp4',width:1920,height:1080,hasAudio:true},assets:{},outPath:'out.mp4'});
}
describe('Editor delivery',()=>{
  it('accepts old documents and rejects oversized and odd frames',()=>{
    const t=sequence();
    expect(timelineSchema.parse(t)).toEqual(t);
    expect(timelineSchema.safeParse({...t,width:1081}).success).toBe(false);
    expect(timelineSchema.safeParse({...t,width:3840,height:3840}).success).toBe(false);
  });
  it.each([[-0.5,4.5,1.5],[0.5,5.5,2.5]])('moves the audio boundary by %s seconds without moving picture', (cut,start,duration)=>{
    const t=sequence(); t.base[1].audioCut=cut;
    const p=plan(t),args=p.build([]);
    expect(p.durationSec).toBe(4);
    expect(args.some((x,i)=>x==='-ss'&&Number(args[i+1])===start)).toBe(true);
    const graph=args[args.indexOf('-filter_complex')+1];
    expect(graph).toContain('concat=n=2:v=0:a=1');
    expect(graph).toContain('atrim=duration='+duration);
  });
  it('stores color, masks, output and mastering in the project',()=>{
    const t=sequence();
    Object.assign(t,{width:1920,height:1080,fps:24,color:{exposure:0.25,warmth:0.1,contrast:1.1,saturation:0.8,hue:4},
      mix:{bass:0,treble:0,volume:0,lufs:-16,compressor:true,denoise:true},
      output:{fadeIn:0.2,fadeOut:0.3,mbps:8,rate:'cbr',blend:false}});
    const args=plan(timelineSchema.parse(t) as Timeline).build([]).join(' ');
    for(const filter of ['lutrgb','hue=','loudnorm','acompressor','afftdn','fade=t=in','nal-hrd=cbr','fps=24'])expect(args).toContain(filter);
  });
});

describe('Long sequences and variable speed', () => {
  it('keeps every second beyond three minutes', () => {
    const t = defaultTimeline({srcIn:0,srcOut:185,captions:[]});
    expect(timelineSchema.parse(t)).toEqual(t);
    expect(plan(t).durationSec).toBe(185);
  });
  it('uses average speed for a linear ramp', () => {
    const t = defaultTimeline({srcIn:0,srcOut:3,captions:[]});
    t.base[0].endSpeed = 2;
    expect(timelineSchema.parse(t)).toEqual(t);
    expect(plan(t).durationSec).toBe(2);
    t.base[0].endSpeed = 0;
    expect(timelineSchema.safeParse(t).success).toBe(false);
  });
});

describe('Tracked masks', () => {
  const points = [[0.1,0.2],[0.6,0.2],[0.4,0.7]];
  const overlay = {id:'o',assetId:'m',track:2,start:0,end:1,assetIn:0,blend:'normal',
    keyframes:[{t:0,x:0.5,y:0.5,rotation:0,scale:1,opacity:1}]};
  const mask = {smooth:0.7,feather:0.01,invert:false,keys:[{t:0,points},{t:0.5,points}]};
  function check(roto:unknown) {
    return timelineSchema.safeParse({...sequence(),overlays:[{...overlay,roto}]});
  }
  it('preserves spline settings and supports existing linear masks', () => {
    const doc = check(mask);
    expect(doc.success && doc.data.overlays[0].roto).toEqual(mask);
    expect(check({...mask,smooth:undefined}).success).toBe(true);
  });
  it('retains mask gaps when a subject leaves and returns', () => {
    const keys=[{t:0,points},{t:0.2,points,hidden:true},{t:0.8,points,hidden:false}];
    const doc=check({...mask,keys});
    expect(doc.success && doc.data.overlays[0].roto?.keys).toEqual(keys);
    expect(check({...mask,keys:[{t:0,points,hidden:'yes'}]}).success).toBe(false);
  });
  it('rejects invalid curve values and mismatched key geometry', () => {
    expect(check({...mask,smooth:1.1}).success).toBe(false);
    expect(check({...mask,keys:[...mask.keys,{t:1,points:[...points,[0.1,0.4]]}]}).success).toBe(false);
  });
});

describe('Watermark edge crop',()=>{
  it.each(['top','bottom','left','right'] as const)('trims %s before framing',edge=>{
    const t=sequence();
    t.canvas.trim={edge,percent:8};
    expect(timelineSchema.parse(t).canvas.trim).toEqual(t.canvas.trim);
    for(const mode of ['fill','pillarbox'] as const){
      t.canvas.mode=mode;
      const args=plan(t).build([]);
      expect(args[args.indexOf('-filter_complex')+1]).toContain('2*ceil(');
    }
    t.canvas.trim.percent=100;
    expect(timelineSchema.safeParse(t).success).toBe(false);
  });
});
