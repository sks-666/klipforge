import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { gameMeme } from './game-memes';
import { readVault } from './vault.service';
import { timelineDuration, timelineSchema } from './timeline.service';

import {analyzeGameplay, visionKey} from './gameplay-vision';

export async function automaticMeme(clip: {id:string; start_ms:number; end_ms:number},
  source: {path:string; offset:number}, workspaceId: string, ffmpeg: string) {
  const key = visionKey();
  if (!key) return { error: 'Connect your OpenAI API key on the Mac to use gameplay vision.' };
  const start = clip.start_ms / 1000;
  const duration = (clip.end_ms - clip.start_ms) / 1000;
  if (duration < 1) return { error: 'Use at least one second of footage.' };
  const {stdout} = await promisify(execFile)('/usr/bin/python3', [
    path.resolve(__dirname, '../../scripts/meme_scan.py'), ffmpeg, source.path,
    String(Math.max(0, start - source.offset)), String(duration),
  ], {timeout: 180000});
  const scan = JSON.parse(stdout) as { moment: number; kind: string };
  const from = Math.max(0, Math.min(duration - 10, scan.moment - 6));
  const to = Math.min(duration, from + 10);
  const analysis = await analyzeGameplay(ffmpeg, source.path, Math.max(0, start + from - source.offset), to - from, key);
  if ('error' in analysis) return analysis;
  const {format, hook, punch, moment} = analysis;
  const timeline = gameMeme(start + from, start + to, {format, hook, punch, moment});
  if ('error' in timeline) return timeline;
  if (format === 'challenge') timeline.captions = timeline.captions.filter(c => c.text !== 'FINAL TRY');
  const total = timelineDuration(timeline);
  const cut = timeline.captions.find(c => c.text === punch)?.startSec ?? total / 2;
  const assets = readVault(workspaceId).filter(item => item.starter);
  const image = assets.find(item => item.name.startsWith(scan.kind === 'fight' ? 'Fire' : scan.kind === 'laugh' ? 'Crying' : 'Skull'));
  const video = assets.find(item => item.name.startsWith('Laughing'));
  for (const item of [image, video]) {
    if (!item) continue;
    const animated = item === video;
    const at = animated ? cut : Math.max(0, cut - 1);
    const length = Math.min(total - at, animated ? Math.min(item.durationSec, 1.6) : 1);
    if (length < .1) continue;
    timeline.overlays.push({
      id: animated ? 'reaction_video' : 'reaction_image', track: animated ? 3 : 2,
      assetId: item.id, start: at, end: at + length, assetIn: 0, blend: 'normal',
      chroma: animated ? {enabled:true,color:'#00ff00',similarity:.25,smoothness:.1,spill:.15} : undefined,
      keyframes: [
        {t:0,x:.5,y:.61,scale:.12,rotation:-8,opacity:1},
        {t:Math.min(length,.24),x:.5,y:.61,scale:animated ? .38 : .25,rotation:0,opacity:1,ease:'bounce'},
      ],
    });
  }
  timelineSchema.parse(timeline);
  return timeline;
}
