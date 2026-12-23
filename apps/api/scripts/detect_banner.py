"""Look for persistent, text-bearing edge banners across a moving source."""
import sys, json, subprocess
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'raw-vendor'))
import cv2 as cv
import numpy as np

def detect(images):
    h,w = images.shape[1:3]
    mid = np.median(images,axis=0).astype(np.uint8)
    stable = (np.abs(images.astype(np.int16)-mid).max(3)<24).mean(0)>=.75
    hsv = cv.cvtColor(mid,cv.COLOR_RGB2HSV)
    white = (mid.min(2)>185)&stable
    teal = cv.inRange(hsv,(72,85,75),(100,255,255))>0
    if stable.mean()>.96 and not teal.any():
        return None
    choices=[]
    for known,mask in [(True,teal&stable),(False,stable)]:
        binary=cv.morphologyEx(mask.astype(np.uint8),cv.MORPH_CLOSE,np.ones((5,7),np.uint8))
        _,_,stats,_=cv.connectedComponentsWithStats(binary)
        for x,y,bw,bh,area in stats[1:]:
            if not (.05*w<bw<.55*w and .018*h<bh<.19*h and 2<bw/bh<12 and area>.55*bw*bh):
                continue
            if y>.18*h and y+bh<.82*h:
                continue
            roi=white[y:y+bh,x:x+bw]
            if not .018<roi.mean()<.6 or cv.connectedComponents(roi.astype(np.uint8))[0]<5:
                continue
            if not known and stable.mean()>.8:
                continue
            pad=max(3,int(.11*bh))
            left=max(0,x-pad)
            right=min(w,x+bw+pad)
            top=max(0,y-pad)
            bottom=min(h,y+bh+pad)
            # Include attached label tabs and small margins at the frame boundary.
            if y<bh*.55:top=0
            if h-y-bh<bh*.55:bottom=h
            choices.append((int(known)*w*h+area,dict(x=float(left/w),y=float(top/h),
                width=float((right-left)/w),height=float((bottom-top)/h))))
    return max(choices,key=lambda c:c[0])[1] if choices else None

if __name__=='__main__':
    file,ff,start,length=sys.argv[1:]
    cmd=[ff,'-v','error','-ss',start,'-i',file,'-t',length,'-an','-vf',
         'fps=10/'+length+',scale=960:-2','-frames:v','10','-c:v','png','-f','image2pipe','-']
    data=subprocess.check_output(cmd)
    frames=[cv.imdecode(np.frombuffer(b'\x89PNG'+piece,np.uint8),1)[:,:,::-1]
            for piece in data.split(b'\x89PNG')[1:]]
    print(json.dumps(detect(np.array(frames)) if len(frames)>=4 else None))
