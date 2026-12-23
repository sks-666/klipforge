"""Follow a user-selected region with sparse optical flow and robust similarity fits."""
from pathlib import Path
import json, sys, subprocess
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'raw-vendor'))
import cv2 as cv
import numpy as np

cv.setNumThreads(2)

def step(prev, frame, outline):
    mask = np.zeros_like(prev)
    cv.fillPoly(mask, [np.rint(outline).astype(np.int32)], 255)
    features = cv.goodFeaturesToTrack(prev, 120, .015, 5, mask=mask)
    if features is None or len(features) < 3:
        return None
    moved, ok, err = cv.calcOpticalFlowPyrLK(prev, frame, features, None)
    back, valid, _ = cv.calcOpticalFlowPyrLK(frame, prev, moved, None)
    keep = ((ok & valid).ravel() > 0) & (np.linalg.norm(back-features, axis=2).ravel() < 1.5) & (err.ravel() < 32)
    if keep.sum() < max(3, .35*len(features)):
        return None
    transform, inliers = cv.estimateAffinePartial2D(features[keep], moved[keep], ransacReprojThreshold=2)
    if transform is None or inliers.sum() < max(3, .55*keep.sum()):
        return None
    if not .80 < np.linalg.norm(transform[0,:2]) < 1.25:
        return None
    return cv.transform(outline[None], transform)[0]

def decode(filename, ff, start, fps, size, count, reverse=False, rgb=False):
    w,h = size
    # Bound the reverse filter's frame buffer even on long clips.
    filters = f'fps={fps},scale={w}:{h},format={"rgb24" if rgb else "gray"}'
    if reverse:
        filters += f',trim=end_frame={count},reverse'
    args = [ff,'-v','error','-ss',str(max(0,start)),'-i',filename,'-an',
            '-vf',filters,'-frames:v',str(count),'-pix_fmt','rgb24' if rgb else 'gray',
            '-f','rawvideo','pipe:1']
    length = w*h*(3 if rgb else 1)
    with subprocess.Popen(args,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL) as reader:
        try:
            for _ in range(count):
                data = reader.stdout.read(length)
                if len(data) != length:
                    return
                yield np.frombuffer(data,np.uint8).reshape((h,w,3) if rgb else (h,w))
        finally:
            if reader.poll() is None:
                reader.terminate()


def adaptive(filename,ff,opts,net):
    from adaptive_track import Follower
    size = np.array(opts['size'])
    fps,count,start = opts['fps'],opts['frames'],opts['start']
    identity = opts['identity']
    ref = next(decode(filename,ff,identity['start'],fps,size,1,rgb=True))
    state = Follower(net,ref,np.array(identity['points'])*size,np.array(opts['points'])*size,opts.get('hidden',False))
    reverse = opts.get('reverse',False)
    first = start-count/fps if reverse else start
    interval = max(2,round(fps/6))
    keys = []
    for i,rgb in enumerate(decode(filename,ff,first,fps,size,count+1,reverse,rgb=True)):
        gray = cv.cvtColor(rgb,cv.COLOR_RGB2GRAY)
        if i:
            flow = None if state.hidden else step(prev,gray,state.current)
            if flow is not None and not np.isfinite(flow).all():
                flow = None
            state.advance(rgb,gray,flow,i%interval==0 or i==count)
            keys.append(dict(frame=i,hidden=bool(state.hidden),
                             points=np.clip(state.current/size,0,1).round(5).tolist()))
        prev = gray
    # Bridge brief blur dropouts only when motion stays spatially plausible.
    last = None
    for i,key in enumerate(keys):
        if key['hidden']:
            continue
        if last is not None and 1<i-last<=round(fps*.25):
            left,right = np.array(keys[last]['points']),np.array(key['points'])
            if np.linalg.norm((left-right).mean(axis=0))<.16:
                for j in range(last+1,i):
                    keys[j].update(hidden=False,points=(left+(right-left)*(j-last)/(i-last)).round(5).tolist())
        last = i
    return [k for i,k in enumerate(keys) if i==0 or i==len(keys)-1 or
            k['hidden']!=keys[i-1]['hidden'] or k['hidden']!=keys[i+1]['hidden'] or
            (not k['hidden'] and k['frame']%opts['stride']==0)]


def track(filename, ff, opts):
    net = None
    if opts.get('adaptive'):
        from adaptive_track import Instances
        net = Instances()
        if opts.get('identity'):
            return adaptive(filename,ff,opts,net)
    size = np.array(opts['size'])
    fps = opts['fps']
    start = opts['start']
    count = opts['frames']
    reverse = opts.get('reverse',False)
    keys = []
    if 'tap' in opts:
        from segment_tap import segment
        rgb = next(decode(filename,ff,start,fps,size,1,rgb=True),None)
        if rgb is None:
            raise ValueError('Frame unavailable')
        outline = net.seed(rgb,opts['tap']) if net else None
        if outline is None:
            outline = segment(rgb,opts['tap'])
        if outline is None:
            return []
        keys.append(dict(frame=0,points=(outline/size).round(6).tolist()))
    else:
        outline = np.array(opts['points'],dtype=float)*size
    first = start-count/fps if reverse else start
    for i,frame in enumerate(decode(filename,ff,first,fps,size,count+1,reverse)):
        if i:
            outline = step(prev,frame,outline)
            if outline is None or np.any(outline < -size*.05) or np.any(outline > size*1.05):
                break
            key = dict(frame=i,points=np.clip(outline/size,0,1).round(6).tolist())
            if keys and keys[-1]['frame'] % opts['stride']:
                keys[-1] = key
            else:
                keys.append(key)
        prev = frame
    return keys


if __name__ == '__main__':
    print(json.dumps(track(sys.argv[1],sys.argv[2],json.loads(sys.argv[3]))))
