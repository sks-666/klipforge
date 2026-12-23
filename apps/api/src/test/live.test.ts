import {it,expect} from 'vitest';
import {playlist, publicUrl, download, LiveBuffer} from '../services/live';

const url=publicUrl('https://example.org/path/live.m3u8');
it('checks child URLs and rejects private destinations before connecting',async()=>{
  expect(()=>publicUrl('file:///tmp/hidden')).toThrow();
  expect(()=>playlist(Buffer.from('#EXTM3U\n#EXTINF:5,\nhttp://example.org/x.ts'),url)).toThrow();
  await expect(download(publicUrl('https://127.0.0.1/'),new AbortController().signal,40)).rejects.toThrow(/Private/);
});
it('resolves a rendition and media sequence relative to the playlist',()=>{
  const index=playlist(Buffer.from('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=4000000\nhd/live.m3u8'),url);
  expect(index.variant?.url.pathname).toBe('/path/hd/live.m3u8');
  const media=playlist(Buffer.from('#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:502\n#EXTINF:6.1,\n../seg.ts'),url);
  expect(media.parts[0].id).toBe(502);
  expect(media.parts[0].url.pathname).toBe('/seg.ts');
});
it('retains the last complete segment at end of stream and releases it on stop',async()=>{
  const ts=Buffer.alloc(376,71);
  const live=new LiveBuffer(async url=>({url,data:url.pathname.endsWith('.ts')?ts:Buffer.from('#EXTM3U\n#EXTINF:15,\na.ts\n#EXTINF:15,\nb.ts\n#EXT-X-ENDLIST')}));
  await live.run(url);
  expect(live.status()).toMatchObject({seconds:15,running:false});
  live.stop();expect(live.seconds).toBe(0);
});

import {platformPage,selectStream} from '../services/live-platform';
it.each([
  ['https://youtu.be/kRZFotY2dsM?t=10','https://www.youtube.com/watch?v=kRZFotY2dsM'],
  ['https://youtube.com/live/kRZFotY2dsM','https://www.youtube.com/watch?v=kRZFotY2dsM'],
  ['https://youtube.com/@channel/live','https://www.youtube.com/@channel/live'],
  ['https://m.twitch.tv/sample_channel?ref=share','https://www.twitch.tv/sample_channel'],
  ['https://www.kick.com/sample-stream/','https://kick.com/sample-stream']
])('canonicalizes %s',(input,page)=>expect(platformPage(publicUrl(input))?.page).toBe(page));
it('keeps unsupported URLs out of the platform extractor',()=>{
  expect(platformPage(publicUrl('https://twitch.tv.example.org/other'))).toBeNull();
  expect(()=>platformPage(publicUrl('https://kick.com/abc/videos/123'))).toThrow();
  expect(()=>selectStream({live_status:'was_live'},'YouTube')).toThrow(/offline/);
});
it.each(['YouTube','Kick','Twitch'])('buffers combined %s HLS and skips separate tracks',async name=>{
  const live=new LiveBuffer(async u=>({url:u,data:u.pathname==='/path/seg.ts'?Buffer.alloc(376,71):Buffer.from('#EXTM3U\n#EXTINF:15,\nseg.ts\n#EXT-X-ENDLIST')}));
  const format={url:url.href,protocol:'m3u8_native',height:720};
  await live.run(url,async()=>selectStream({is_live:true,formats:[format,{...format,acodec:'none',url:'https://example.org/video'}]},name));
  expect(live.seconds).toBe(15);
});
