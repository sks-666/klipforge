"""Appearance-gated instance masks with a local template fallback."""
import cv2 as cv
import numpy as np
from segment_tap import session


def sample(contour, n=48, previous=None):
    """Match winding and starting point before interpolating changing outlines."""
    c = np.asarray(contour, np.float32).reshape(-1,2)
    if cv.contourArea(c,oriented=True)<0:
        c = c[::-1]
    closed = np.vstack([c,c[0]])
    arc = np.r_[0,np.cumsum(np.linalg.norm(np.diff(closed,axis=0),axis=1))]
    t = np.linspace(0,arc[-1],n,endpoint=False)
    p = np.stack([np.interp(t,arc,axis) for axis in closed.T],axis=1)
    if previous is not None:
        offsets = np.arange(n)
        choices = p[(offsets[:,None]+offsets)%n]
        p = choices[np.argmin(np.sum((choices-previous)**2,axis=(1,2)))]
    return p


def box(p):
    return np.r_[p.min(0),p.max(0)]


def overlap(a,b):
    ab = np.maximum(0,np.minimum(a[2:],b[2:])-np.maximum(a[:2],b[:2])).prod()
    return ab/max(1,(a[2:]-a[:2]).prod()+(b[2:]-b[:2]).prod()-ab)


class Instances:
    def __init__(self):
        self.net = session('yolov8n-seg.onnx')

    def detect(self,rgb,category=None):
        h,w = rgb.shape[:2]
        scale = 640/max(w,h)
        sw,sh = round(w*scale),round(h*scale)
        x,y = (640-sw)//2,(640-sh)//2
        image = np.full((640,640,3),114,np.uint8)
        image[y:y+sh,x:x+sw] = cv.resize(rgb,(sw,sh))
        tensor = np.ascontiguousarray(image.transpose(2,0,1)[None],np.float32)/255
        pred,proto = self.net.run(None,{'input':tensor})
        rows = pred[0].T
        classes = rows[:,4:84].argmax(1)
        scores = rows[np.arange(len(rows)),4+classes]
        ids = np.flatnonzero((scores>.23) & ((classes==category) if category is not None else True))
        if not len(ids):
            return
        boxes = rows[ids,:4].copy()
        boxes[:,:2] -= boxes[:,2:]*.5
        for j in cv.dnn.NMSBoxes(boxes.tolist(),scores[ids].tolist(),.23,.5,top_k=80):
            k = ids[j]
            l,t,bw,bh = boxes[j]
            u,v = max(0,int((l-x)/scale)),max(0,int((t-y)/scale))
            r,b = min(w,int((l+bw-x)/scale)+1),min(h,int((t+bh-y)/scale)+1)
            if r-u<6 or b-v<6:
                continue
            logits = (rows[k,84:] @ proto[0].reshape(32,-1)).reshape(160,160)
            transform = np.array([[4/scale,0,(1.5-x)/scale-u],[0,4/scale,(1.5-y)/scale-v]])
            binary = (cv.warpAffine(logits,transform,(r-u,b-v))>0).astype(np.uint8)
            outlines,_ = cv.findContours(binary,cv.RETR_EXTERNAL,cv.CHAIN_APPROX_SIMPLE)
            if outlines:
                c = max(outlines,key=cv.contourArea)
                if cv.contourArea(c)>50:
                    yield int(classes[k]),float(scores[k]),c[:,0]+[u,v]

    def seed(self,rgb,tap):
        xy = tuple(np.array(tap)*rgb.shape[1::-1])
        hits = [(score,c) for _,score,c in self.detect(rgb) if
                cv.pointPolygonTest(c.astype(np.float32),xy,False)>=0]
        return sample(max(hits,key=lambda x:x[0])[1]) if hits else None


def appearance(rgb,points):
    x,y,w,h = cv.boundingRect(points.astype(np.float32))
    x,y = max(x,0),max(y,0)
    roi = rgb[y:y+h,x:x+w]
    mask = np.zeros(roi.shape[:2],np.uint8)
    cv.fillPoly(mask,[np.rint(points-[x,y]).astype(np.int32)],255)
    # Spatial colour distributions retain clothing and paint cues across poses.
    lab = cv.cvtColor(roi,cv.COLOR_RGB2LAB)
    parts = []
    for start,end in [(0,h),(0,int(.58*h)),(int(.58*h),h)]:
        hist = cv.calcHist([lab[start:end]],[0,1,2],mask[start:end],[8,12,12],[0,256]*3)
        parts.append(np.sqrt(hist.ravel()/max(1,hist.sum())))
    return np.stack(parts)


def similarity(a,b):
    return float(np.sum(a*b,axis=1) @ [.5,.3,.2])


class Follower:
    def __init__(self,net,rgb,seed,points,hidden):
        self.net = net
        self.seed = seed
        self.identity = appearance(rgb,seed)
        self.category = None
        self.current = points
        self.hidden = hidden
        self.missed = 0
        self.velocity = np.zeros(2)
        self.size = np.array(rgb.shape[1::-1])
        matches = [(overlap(box(seed),box(c)),kind) for kind,_,c in net.detect(rgb)]
        if matches and max(matches)[0]>.55:
            self.category = max(matches)[1]
        x,y,w,h = cv.boundingRect(seed.astype(np.float32))
        self.template = cv.cvtColor(rgb[y:y+h,x:x+w],cv.COLOR_RGB2GRAY)

    def match(self,rgb,gray,prior):
        if self.category is None:
            # For unusual objects use the original patch, never the last uncertain frame.
            if self.template.std()<5:
                return None
            best = (.78,None)
            for scale in (1.,.8,1.2):
                patch = cv.resize(self.template,None,fx=scale,fy=scale)
                if np.any(np.array(patch.shape)>gray.shape):
                    continue
                _,score,_,pos = cv.minMaxLoc(cv.matchTemplate(gray,patch,cv.TM_CCOEFF_NORMED))
                if score>best[0]:
                    best = (score,(self.seed-self.seed.min(0))*scale+pos)
            return best[1]
        choices = []
        for kind,confidence,c in self.net.detect(rgb):
            spatial = overlap(box(c),box(prior))
            # A clipped vehicle may change detector labels near the border.
            # Require strong spatial continuity for any cross-label correction.
            alternate = kind!=self.category
            if alternate and (self.hidden or spatial<.48 or 0 in (kind,self.category)):
                continue
            same = similarity(self.identity,appearance(rgb,c))
            if alternate and same<.70:
                continue
            ratio = np.linalg.norm(np.ptp(c,axis=0))/max(1,np.linalg.norm(np.ptp(self.seed,axis=0)))
            if self.hidden or spatial<.08:
                if same<.83 or confidence<.38 or not .35<ratio<2.6:
                    continue
                score = same+.06*confidence
            else:
                if same < (.81 if self.category==0 and spatial<.55 else .63 if self.category==0 else .46):
                    continue
                score = .54*same+.40*spatial+.06*confidence
            choices.append((score,c))
        choices.sort(key=lambda pair:-pair[0])
        if not choices or (self.hidden and len(choices)>1 and choices[0][0]-choices[1][0]<.07):
            return None
        return sample(choices[0][1],len(self.current),self.current)

    def advance(self,rgb,gray,flow,refresh):
        prior = self.current+self.velocity if flow is None else flow
        if refresh or (flow is None and not self.hidden):
            match = self.match(rgb,gray,prior)
            if match is not None:
                self.velocity = np.zeros(2) if self.hidden else np.median(match-self.current,axis=0)
                self.current = match
                self.missed = 0
                self.hidden = False
                return
            self.missed += 1
        if self.hidden:
            return
        if flow is not None:
            if self.missed and self.category==0 and similarity(self.identity,appearance(rgb,np.clip(flow,0,self.size-1)))<.77:
                self.hidden=True
                return
            self.velocity = np.median(flow-self.current,axis=0)
        extent = np.ptp(prior,axis=0)
        clipped = np.clip(prior,0,self.size-1)
        fraction = np.ptp(clipped,axis=0).prod()/max(1,extent.prod())
        # Allow a partial object to finish exiting as long as its texture still moves.
        edge_flow = (self.category not in (None,0) and flow is not None and
                     fraction<.99 and np.linalg.norm(self.velocity)>.35)
        lost = self.missed>1 and (flow is None or self.category==0 or
                                 (self.missed>4 and self.category is not None and not edge_flow))
        if fraction<(.18 if edge_flow else .55) or lost:
            self.hidden = True
            return
        self.current = prior
