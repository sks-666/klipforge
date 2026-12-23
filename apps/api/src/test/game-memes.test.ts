import {expect,it} from 'vitest';
import {gameMeme,memeOptions} from '../services/game-memes';
import {buildTimelineRender,timelineDuration} from '../services/timeline.service';

it.each(['pov','versus','ranking','challenge','expectation','custom','reaction','loop'])('renders %s from arbitrary gameplay', format => {
  for (const moment of [10,60,90]) {
    const timeline = gameMeme(5,15,memeOptions.parse({format,moment,hook:'Setup',punch:'Reveal'}));
    if ('error' in timeline) throw new Error(timeline.error);
    expect(timeline.captions.map(c => c.text)).toContain('Reveal');
    expect(timeline.base.every(segment => segment.srcIn >= 5 && segment.srcOut <= 15)).toBe(true);
    const plan = buildTimelineRender({timeline,source:{path:'original.mp4',width:1920,height:1080,hasAudio:true},assets:{},outPath:'out.mp4'});
    expect(plan.durationSec).toBeCloseTo(timelineDuration(timeline));
    expect(plan.build([]).join(' ')).not.toContain('NaN');
  }
});
