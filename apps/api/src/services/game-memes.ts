import { z } from 'zod';
import { defaultTimeline, timelineDuration, timelineSchema } from './timeline.service';
import type { CaptionCue } from './captions.service';

export const memeOptions = z.object({
  format: z.enum(['auto', 'classic', 'pov', 'versus', 'expectation', 'ranking', 'reaction', 'loop', 'challenge', 'custom']),
  hook: z.string().trim().max(90),
  punch: z.string().trim().max(90),
  moment: z.number().min(10).max(90),
});
type Options = z.infer<typeof memeOptions>;

export function gameMeme(start: number, end: number, options: Options) {
  const duration = end - start;
  if (duration < 1) return { error: 'Choose a clip at least one second long.' };
  const { format, hook, punch } = options;
  const split = duration * options.moment / 100;
  const timeline = defaultTimeline({ srcIn: start, srcOut: end, captions: [] });
  const source = timeline.base[0];
  const segment = (id: string, from: number, to: number, speed = 1) => ({
    ...source, id, srcIn: start + from, srcOut: start + to, speed,
  });
  const caption = (text: string, from: number, to: number, style: CaptionCue['style'], y: number) => {
    if (!text || to <= from) return;
    timeline.captions.push({
      id: 'line_' + timeline.captions.length, text, style, size: text.length > 30 ? 0.042 : 0.059,
      startSec: from, endSec: to, xFrac: 0.5, yFrac: y,
      anim: style === 'impact' ? 'shake' : 'pop', color: style === 'pill' ? '#6534bf' : '#ffdc42',
    });
  };
  const zoom = (time: number, scale: number, shake = 0) => {
    timeline.camera.push({ t: time, scale, x: 0.5, y: 0.5, shake });
  };
  const before = segment('setup', 0, split);
  const after = segment('payoff', split, duration);
  if (format === 'ranking') {
    const third = duration / 3;
    timeline.base = [segment('third', 0, third), segment('second', third, third * 2), segment('first', third * 2, duration)];
    caption(hook, 0, duration, 'pill', 0.16);
    for (let i = 0; i < 3; i++) {
      caption('#' + (3 - i), i * third, (i + 1) * third, 'impact', 0.29);
      zoom(i * third, 1.15 + i * 0.1);
      zoom(i * third + Math.min(0.35, third * 0.8), 1);
    }
    caption(punch, third * 2, duration, 'meme', 0.74);
  } else if (format === 'reaction') {
    const replay = segment('replay', Math.max(0, split - 1.6), split, 0.55);
    timeline.base = [before, { ...source, id: 'hold', kind: 'freeze', freezeOf: 'source',
      srcIn: start + split, srcOut: start + split, freezeDur: 0.85 }, replay, after];
    caption(hook, 0, split, 'pill', 0.18);
    caption(punch, split, split + 0.85, 'impact', 0.38);
    const resume = timelineDuration(timeline) - (duration - split);
    caption('REPLAY', split + 0.85, resume, 'pill', 0.2);
    zoom(split - 0.08, 1);
    zoom(split, 1.65, 14);
    zoom(resume - 0.05, 1.15);
    zoom(resume, 1);
  } else if (format === 'loop') {
    timeline.base = [after, before];
    caption(hook, 0, duration - split, 'impact', 0.21);
    caption(punch, duration - split, duration, 'meme', 0.73);
  } else {
    const versus = format === 'versus';
    const challenge = format === 'challenge';
    timeline.base = [before, after];
    if (challenge) before.speed = 1.5;
    if (format === 'expectation') after.speed = 0.7;
    const cut = split / before.speed;
    const total = timelineDuration(timeline);
    caption(hook, 0, cut, 'pill', 0.2);
    caption(punch, cut, total, versus ? 'pill' : 'meme', versus ? 0.2 : 0.73);
    if (versus) caption('VS', cut * 0.8, cut + (total - cut) * 0.2, 'impact', 0.47);
    if (challenge) caption('FINAL TRY', cut, total, 'impact', 0.19);
    if (format !== 'custom') {
      zoom(Math.max(0, cut - 0.12), 1);
      zoom(cut, challenge ? 1.5 : 1.28, versus ? 12 : 0);
      zoom(Math.min(total, cut + 0.65), 1);
    }
  }
  if (!timelineSchema.safeParse(timeline).success) return { error: 'These settings are outside the editor limits.' };
  return timeline;
}
