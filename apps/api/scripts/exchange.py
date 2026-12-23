"""Build a portable source edit plus cut-preserving rendered conform timelines."""
import json
import sys
import zipfile
from pathlib import Path
from xml.etree import ElementTree as ET

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'raw-vendor'))
import opentimelineio as otio

S = otio.schema
node = ET.SubElement


def fcpxml(t, cuts):
    fps = t['fps']
    root = ET.Element('fcpxml', version='1.9')
    res = node(root, 'resources')
    node(res, 'format', id='r1', frameDuration=f'1/{fps}s',
         width=str(t['width']), height=str(t['height']), colorSpace='1-1-1 (Rec. 709)')
    duration = f'{cuts[-1]}/{fps}s'
    asset = node(res, 'asset', id='r2', name='Master.mov', start='0s', duration=duration,
                 format='r1', hasVideo='1', hasAudio='1', audioSources='1', audioChannels='2')
    node(asset, 'media-rep', kind='original-media', src='file:///Master.mov')
    project = node(root, 'project', name='KlipForge conform')
    seq = node(project, 'sequence', format='r1', duration=duration, tcStart='0s',
               tcFormat='NDF', audioLayout='stereo', audioRate='48k')
    spine = node(seq, 'spine')
    for i, (start, end) in enumerate(zip(cuts, cuts[1:])):
        node(spine, 'asset-clip', ref='r2', name=f'Shot {i+1}', offset=f'{start}/{fps}s',
             start=f'{start}/{fps}s', duration=f'{end-start}/{fps}s', format='r1')
    return '<!DOCTYPE fcpxml>\n' + ET.tostring(root, encoding='unicode')


def premiere(t, cuts):
    def field(parent, key, val):
        node(parent, key).text = str(val)

    def rate(parent):
        r = node(parent, 'rate')
        field(r, 'timebase', t['fps'])
        field(r, 'ntsc', 'FALSE')

    def video(parent):
        spec = node(parent, 'samplecharacteristics')
        rate(spec)
        for key in ('width', 'height'):
            field(spec, key, t[key])
        field(spec, 'pixelaspectratio', 'square')
        field(spec, 'fielddominance', 'none')

    def audio(parent):
        spec = node(parent, 'samplecharacteristics')
        field(spec, 'depth', 24)
        field(spec, 'samplerate', 48000)

    root = ET.Element('xmeml', version='5')
    seq = node(root, 'sequence', id='sequence-1')
    field(seq, 'name', 'KlipForge conform')
    field(seq, 'duration', cuts[-1])
    rate(seq)
    media = node(seq, 'media')
    for kind in ('video','audio'):
        stream = node(media, kind)
        (video if kind == 'video' else audio)(node(stream,'format'))
        track = node(stream, 'track')
        if kind == 'audio':
            track.set('premiereTrackType', 'Stereo')
        for i, (start,end) in enumerate(zip(cuts,cuts[1:]),1):
            clip = node(track, 'clipitem', id=f'{kind}-{i}')
            field(clip, 'name', 'Master.mov')
            field(clip, 'duration', cuts[-1])
            rate(clip)
            for k,v in [('start',start),('end',end),('in',start),('out',end)]:
                field(clip,k,v)
            file = node(clip,'file',id='file-1')
            if i == 1 and kind == 'video':
                field(file,'name','Master.mov')
                field(file,'pathurl','file://localhost/Master.mov')
                rate(file)
                field(file,'duration',cuts[-1])
                contents = node(file,'media')
                video(node(contents,'video'))
                channels = node(contents,'audio')
                audio(channels)
                field(channels,'channelcount',2)
            source = node(clip,'sourcetrack')
            field(source,'mediatype',kind)
            field(source,'trackindex',1)
            for other in ('video','audio'):
                link = node(clip,'link')
                field(link,'linkclipref',f'{other}-{i}')
                field(link,'mediatype',other)
                field(link,'trackindex',1)
                field(link,'clipindex',i)
    return '<!DOCTYPE xmeml>\n' + ET.tostring(root, encoding='unicode')


def source_edit(t, names, refs, cuts):
    fps = t['fps']
    edit = S.Timeline(name='KlipForge sources')

    def span(start, duration):
        return otio.opentime.TimeRange(otio.opentime.RationalTime(start,fps),
                                       otio.opentime.RationalTime(duration,fps))

    def track(name):
        lane = S.Track(name=name,kind=S.TrackKind.Video if name.startswith('V') else S.TrackKind.Audio)
        edit.tracks.append(lane)
        return lane

    def insert(lane, item, start, end, src, speed=1, rendered=False):
        pos = round(lane.duration().rescaled_to(fps).value) if len(lane) else 0
        if start > pos:
            lane.append(S.Gap(source_range=span(0,start-pos)))
        if end <= start:
            return
        key = item.get('assetId') or 'source'
        filename = 'Master.mov' if rendered else names[key]
        ref = S.ExternalReference(target_url=filename)
        clip = S.Clip(name=item['id'],media_reference=ref,source_range=span(src,end-start))
        if speed != 1:
            clip.effects.append(S.LinearTimeWarp(time_scalar=speed))
        clip.metadata['KlipForge'] = item
        lane.append(clip)

    v1, a1 = track('V1'), track('A1')
    edges = cuts[:]
    for i,s in enumerate(t['base']):
        if i == 0:
            continue
        prev = t['base'][i-1]
        if any(x.get('endSpeed') or x['kind']=='freeze' for x in [s,prev]):
            continue
        delta = max(-min((cuts[i]-cuts[i-1])*.49, fps*s['srcIn']/s['speed']),
                    min(fps*s.get('audioCut',0),(cuts[i+1]-cuts[i])*.49))
        edges[i] += round(delta)
    for i,s in enumerate(t['base']):
        rendered = s['kind']=='freeze' or bool(s.get('endSpeed'))
        src = cuts[i] if rendered else round(s['srcIn']*fps)
        speed = 1 if rendered else s['speed']
        insert(v1,s,cuts[i],cuts[i+1],src,speed,rendered)
        if not s.get('muted') and s['kind']!='freeze' and refs[s.get('assetId') or 'source'].get('hasAudio'):
            insert(a1,s,edges[i],edges[i+1],round(s['srcIn']*fps+(edges[i]-cuts[i])*s['speed']),
                   (s['speed']+s.get('endSpeed',s['speed']))/2)
    for group, prefix in [('overlays','V'),('audio','A')]:
        lanes = {}
        for item in sorted(t[group],key=lambda x:(x['track'],x['start'])):
            start, end = round(item['start']*fps), min(cuts[-1],round(item['end']*fps))
            if end <= start:
                continue
            name = prefix+str(item['track'])
            choices = lanes.setdefault(name,[])
            lane = next((l for l in choices if l.duration().value <= start),None)
            if lane is None:
                lane = track(name if not choices else name+'-'+str(len(choices)+1))
                choices.append(lane)
            ref = refs[item['assetId']]
            length = max(1,round(ref.get('durationSec',0)*fps))
            offset = round(item['assetIn']*fps)
            if ref.get('kind')=='image':
                insert(lane,item,start,end,0)
                lane[-1].effects.append(S.FreezeFrame())
                continue
            offset %= length
            while start < end:
                stop = min(end,start+length-offset)
                insert(lane,item,start,stop,offset)
                if group=='audio':
                    break
                start,offset = stop,0
    return otio.adapters.write_to_string(edit,adapter_name='otio_json')


def package(spec, master, destination):
    t = spec['timeline']
    cuts = [0]
    seconds = 0
    for duration in spec['durations']:
        seconds += duration
        cuts.append(round(seconds*t['fps']))
    refs = spec['assets']
    names = {}
    with zipfile.ZipFile(destination,'w',allowZip64=True) as out:
        out.write(master,'Master.mov')
        for i,(key,media) in enumerate(refs.items()):
            path = Path(media['path'])
            names[key] = f'Media/Source-{i+1:03d}{path.suffix}'
            out.write(path,names[key])
        out.writestr('Sources.otio',source_edit(t,names,refs,cuts))
        out.writestr('Final Cut.fcpxml',fcpxml(t,cuts))
        out.writestr('Premiere.xml',premiere(t,cuts))
        out.writestr('Timeline.json',json.dumps({'timeline':t,'media':names},indent=2))
        out.writestr('README.txt', '''Extract the entire folder first.
Import Final Cut.fcpxml or Premiere.xml and relink Master.mov in this folder.
These are editable cuts on the finished picture and stereo mix. Effects are baked in.
For source editing open Sources.otio in an OTIO-capable editor. Relink Media if needed.
Tracks preserve cut positions and source offsets. Effects, titles, gain, masks and transitions
are metadata or stored in Timeline.json. Rebuild them using Master.mov for reference.
Freeze and ramp picture uses the rendered master at those cuts. Disable extra overlays there.
Ramp audio uses average speed. Importer support for speed effects and stills varies.
Timeline.json uses packaged source times. Keep original KlipForge projects for nested edits.
The archive contains complete referenced files, including material outside the cuts.
''')

if __name__ == '__main__':
    package(json.loads(Path(sys.argv[1]).read_text()),sys.argv[2],sys.argv[3])
