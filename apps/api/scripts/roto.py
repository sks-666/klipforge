"""Rasterize keyframed closed paths in overlay-local coordinates."""
import json, math, sys, subprocess
from PIL import Image, ImageDraw, ImageFilter
def outline(points, smooth):
    if not smooth:
        return points
    result = []
    n = len(points)
    for i, p in enumerate(points):
        prev, q, nxt = points[i-1], points[(i+1)%n], points[(i+2)%n]
        for j in range(16):
            u = j/16
            v = 1-u
            result.append(tuple(round(v*v*(1+2*u)*p[k] + u*u*(1+2*v)*q[k] +
                smooth*u*v*(v*(q[k]-prev[k])-u*(nxt[k]-p[k]))/2) for k in range(2)))
    return result

params=json.load(open(sys.argv[1]))
ff=sys.argv[2]
for mask in params:
    keys=sorted(mask['keys'],key=lambda k:k['t'])
    fps=mask['fps']
    proc=subprocess.Popen([ff,'-v','error','-y','-f','rawvideo','-pix_fmt','gray','-s','768x768','-r',str(fps),'-i','pipe:0','-c:v','ffv1',mask['output']],stdin=subprocess.PIPE)
    try:
        pos=0
        for frame in range(math.ceil(fps*mask['duration'])+1):
            t=frame/fps
            while pos<len(keys)-1 and keys[pos+1]['t']<=t+1e-7: pos+=1
            a,b=keys[pos],keys[min(pos+1,len(keys)-1)]
            if a.get('hidden'):
                proc.stdin.write(bytes(768*768))
                continue
            u=0 if b.get('hidden') else min(1,max(0,(t-a['t'])/max(1e-9,b['t']-a['t'])))
            pts=[tuple(768*(x*(1-u)+y*u) for x,y in zip(p,q)) for p,q in zip(a['points'],b['points'])]
            pts=[tuple(map(round,p)) for p in outline(pts,mask.get('smooth',0))]
            image=Image.new('L',(768,768),255 if mask['invert'] else 0)
            ImageDraw.Draw(image).polygon(pts,fill=0 if mask['invert'] else 255)
            if mask['feather']:image=image.filter(ImageFilter.GaussianBlur(mask['feather']*768))
            proc.stdin.write(image.tobytes())
    finally:
        proc.stdin.close()
        if proc.wait(): raise RuntimeError('Mask render failed')
