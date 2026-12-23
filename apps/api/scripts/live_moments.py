"""Classify overlapping local HLS windows with Vosk, YAMNet and Apple Vision."""
import sys,json,subprocess,tempfile,re
from pathlib import Path
root=Path(__file__).resolve().parents[1]
vendor=root/'speech-vendor'
sys.path[:0]=[str(vendor),str(root/'raw-vendor')]
import numpy as np

def tokens(text):
    return re.findall(r"\w+",text.casefold().replace("'","").replace("’",""))

def matches(text,phrase):
    target=tokens(phrase)
    words=tokens(text)
    return bool(target) and any(words[i:i+len(target)]==target for i in range(len(words)))

def transcript(audio):
    import vosk
    vosk.SetLogLevel(-1)
    decoder=vosk.KaldiRecognizer(vosk.Model(str(vendor/'vosk-model-small-en-us-0.15')),16000)
    parts=[]
    for i in range(0,len(audio),8000):
        if decoder.AcceptWaveform(audio[i:i+8000]):
            parts.append(json.loads(decoder.Result())['text'])
    parts.append(json.loads(decoder.FinalResult())['text'])
    return ' '.join(parts)

def scores(samples):
    import onnxruntime as ort
    settings=ort.SessionOptions()
    settings.intra_op_num_threads=2
    model=ort.InferenceSession(str(vendor/'yamnet.onnx'),settings,providers=['CPUExecutionProvider'])
    return model.run(['output_0'],{'waveform':samples.astype(np.float32)/32768})[0]

def classify(samples,events,options,video):
    # AudioSet 13–18 cover laughter, giggles, snickers and chuckles.
    laughter=events[:,13:19].max(1)
    if options['funny'] and (laughter.max()>.48 or (laughter>.17).sum()>=2):
        return 'Funny reaction'
    if not options['fight']:return
    gun=events[:,421:424].max(1)
    explosions=events[:,420]
    # Quiet game audio under commentary can mask individual shots.
    repeated=np.convolve((gun>.016).astype(int),np.ones(5),mode='full')[2:len(gun)+2]>=2
    candidates=(gun>.045)|(explosions>.35)|((gun>.016)&repeated)
    if not candidates.any():return
    bands=np.diff(samples.astype(float)/32768)
    rms=np.sqrt(np.mean(bands[:len(bands)//800*800].reshape(-1,800)**2,axis=1))
    bursts=np.where((rms[1:]>2*rms[:-1])&(rms[1:]>max(.003,np.median(rms)*1.5)))[0]*.05
    frames=video()
    motion=np.abs(np.diff(frames.astype(float),axis=0)).mean((1,2))
    for k in np.where(candidates)[0]:
        t=k*.48+.48
        moving=motion[max(0,int(t*5)-7):int(t*5)+8]
        if (moving>12).sum()>=3 and (np.sum(abs(bursts-t)<1.6)>=3 or (repeated[k] and np.sum(abs(bursts-t)<1.6)>=2 and np.median(moving)>20) or (gun[k:k+4]>.15).sum()>=2):
            return 'Intense fight'

def detect(ff,options):
    with tempfile.TemporaryDirectory() as d:
        src=Path(d)/'sample.ts'
        src.write_bytes(sys.stdin.buffer.read())
        base=[ff,'-v','error','-protocol_whitelist','file','-threads','2','-f','mpegts','-i',str(src)]
        audio=subprocess.run(base+['-vn','-ar','16000','-ac','1','-f','s16le','-'],stdout=subprocess.PIPE).stdout
        phrase=options['text']
        following=options.get('following','')
        if phrase and audio:
            spoken=transcript(audio)
            if matches(spoken,phrase):return 'Spoken · '+phrase
            # Give a spoken trigger time to finish its sentence.
            if following.startswith('Spoken') and len(tokens(spoken))>=3 and len(audio)>=64000:
                tail=np.frombuffer(audio[-64000:],dtype='<i2')
                if scores(tail)[:,0].mean()>.58:return following
        def video():
            pixels=subprocess.check_output(base+['-an','-vf','fps=5,scale=96:54','-pix_fmt','gray','-f','rawvideo','-'])
            return np.frombuffer(pixels,np.uint8).reshape(-1,54,96)
        if len(audio)>=32000 and (following or options['fight'] or options['funny']):
            samples=np.frombuffer(audio,dtype='<i2')
            events=scores(samples)
            if following and (events[:,13:19].max()>.18 or events[:,421:424].max()>.12):
                return following
            label=classify(samples,events,options,video)
            if label:return label
        if phrase or options['funny']:
            subprocess.run(base+['-an','-vf','fps=1,scale=960:-2','-frames:v','15',d+'/%02d.jpg'],check=True)
            for frame in sorted(Path(d).glob('*.jpg'),reverse=True):
                result=subprocess.check_output([str(root/'bin/vision-ocr'),str(frame)])
                words=' '.join(json.loads(result)['texts']).casefold()
                if phrase and matches(words,phrase):return 'Text · '+phrase
                if options['funny'] and re.search(r'\b(lmao|rofl|lol|(?:ha){2,}|laughs|laughter)\b',words):return 'Funny moment'
if __name__=='__main__':print(json.dumps(detect(sys.argv[1],json.loads(sys.argv[2]))))
