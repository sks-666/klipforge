"""Local temporal banner repair with LaMa anchor frames and motion compensation."""
import sys, json, subprocess, math
from pathlib import Path
vendor=Path(__file__).resolve().parents[1]/'raw-vendor'
sys.path.insert(0,str(vendor))
import cv2 as cv
import numpy as np
import onnxruntime as ort
cv.setNumThreads(2)

def predict(session,frames,mask):
    # Pair a frame with its own reflection only as network context at the edge.
    h,w=mask.shape
    images=np.zeros((512,512,3),np.float32)
    masks=np.zeros((512,512),np.float32)
    for i in range(4):
        y,x=256*(i//2),256*(i%2)
        tile=cv.resize(frames[min(i,len(frames)-1)],(256,128),interpolation=cv.INTER_AREA)
        m=cv.resize(mask,(256,128),interpolation=cv.INTER_AREA)
        images[y:y+256,x:x+256]=np.vstack([tile[::-1],tile])
        masks[y:y+256,x:x+256]=np.vstack([m[::-1],m])>0
    result=session.run(None,{'image':images.transpose(2,0,1)[None]/255,'mask':masks[None,None]})[0][0].transpose(1,2,0)
    for i in range(len(frames)):
        y,x=256*(i//2)+128,256*(i%2)
        yield cv.resize(result[y:y+128,x:x+256],(w,h),interpolation=cv.INTER_CUBIC)

def motion(a,b,keep):
    p=cv.goodFeaturesToTrack(a,120,.008,5,mask=keep)
    if p is None or len(p)<4:return np.zeros(2)
    q,ok,err=cv.calcOpticalFlowPyrLK(a,b,p,None,winSize=(23,23))
    delta=(q-p)[(ok==1)&(err<24)]
    if len(delta)<4:return np.zeros(2)
    return np.median(delta,axis=0)

def refine(raw,fill,mask):
    h,w=mask.shape
    # Match real boundary colours, discount isolated bright HUD glyphs.
    border=cv.dilate(mask,np.ones((21,21),np.uint8))>mask
    ring=raw[border].astype(np.float32)
    if not len(ring):return fill
    median=np.median(ring,axis=0)
    contrast=np.percentile(np.abs(ring-median).max(1),85)
    if contrast<34:
        # Suppress high-amplitude hallucinations in uniform skies.
        delta=fill-median
        gain=np.clip((34-contrast)/15,0,1)
        fill=median+delta*(1-gain)+gain*9*np.tanh(delta/10)
    # Solve the boundary colour correction harmonically in a coarse-to-fine pyramid.
    err=(raw-fill).astype(np.float32)
    known=1-mask.astype(np.float32)/255
    residual=np.zeros_like(err)
    for scale in [16,8,4,2,1]:
        size=(max(1,w//scale),max(1,h//scale))
        residual=cv.resize(residual,size)
        weight=cv.resize(known,size,interpolation=cv.INTER_AREA)[:,:,None]
        target=cv.resize(err*known[:,:,None],size,interpolation=cv.INTER_AREA)
        for _ in range(9):
            residual=target+(1-weight)*cv.blur(residual,(3,3))
    return fill+residual

def recover_detail(frames,mask):
    """Recover occluded texture from nearby frames when camera motion reveals it."""
    h,w=mask.shape
    gray=[cv.cvtColor(f,cv.COLOR_RGB2GRAY) for f in frames]
    valid=255-cv.dilate(mask,np.ones((9,9),np.uint8))
    links=[]
    for a,b in zip(gray,gray[1:]):
        p=cv.goodFeaturesToTrack(a,300,.006,4,mask=valid)
        link=None
        if p is not None and len(p)>=10:
            # Seed large horizontal pans from the unoccluded strip below the banner.
            row=np.where(mask)[0].max()+6
            seed=p.copy()
            if row+40<h:
                template=a[row:row+min(100,(h-row)//2),w//3:2*w//3]
                _,quality,_,pos=cv.minMaxLoc(cv.matchTemplate(b,template,cv.TM_CCOEFF_NORMED))
                if quality>.63:
                    seed+=np.float32([pos[0]-w//3,pos[1]-row])
            q,ok,err=cv.calcOpticalFlowPyrLK(a,b,p,seed,winSize=(19,19),maxLevel=2,flags=cv.OPTFLOW_USE_INITIAL_FLOW)
            good=(ok[:,0]>0)&(err[:,0]<20)
            if good.sum()>=10:
                mat,inliers=cv.estimateAffinePartial2D(p[good],q[good],ransacReprojThreshold=2.5)
                if mat is not None and inliers.sum()>=max(8,.45*good.sum()) and .88<np.linalg.det(mat[:,:2])<1.14:
                    link=np.vstack([mat,[0,0,1]])
        links.append(link)
    for i,raw in enumerate(frames):
        score=np.zeros((h,w),np.float32)
        detail=raw.copy()
        for direction in [-1,1]:
            transform=np.eye(3)
            for d in range(1,9):
                j=i+d*direction
                if j<0 or j>=len(frames):break
                m=links[min(j,j-direction)]
                if m is None:break
                transform=transform@(m if direction<0 else np.linalg.inv(m))
                if np.linalg.norm(transform[:2,2])<8:continue
                support=cv.warpAffine(valid,transform[:2],(w,h))==255
                known=support&(valid>0)
                if known.sum()<500:continue
                candidate=cv.warpAffine(frames[j],transform[:2],(w,h))
                error=cv.absdiff(candidate,raw).mean(2)
                loss=np.percentile(error[known],70)
                if loss>21:continue
                weight=cv.distanceTransform(support.astype(np.uint8),cv.DIST_L2,3)
                confidence=np.minimum(1,weight/8)*min(1,(21-loss)/9)*(1-.035*d)
                better=(confidence>score)&(mask>0)
                detail[better]=candidate[better]
                score[better]=confidence[better]
        yield detail,cv.GaussianBlur(score,(7,7),1.4)[:,:,None]

def fix(frames,session,mask,step):
    h,w=mask.shape
    keep=255-cv.dilate(mask,np.ones((13,13),np.uint8))
    gray=[cv.cvtColor(f,cv.COLOR_RGB2GRAY) for f in frames]
    shifts=np.cumsum([np.zeros(2)]+[motion(a,b,keep) for a,b in zip(gray,gray[1:])],axis=0)
    ids=list(range(0,len(frames),step))
    if ids[-1]!=len(frames)-1:ids.append(len(frames)-1)
    # Avoid interpolating through abrupt pans, cuts and nearby moving edges.
    for j in range(1,len(frames)):
        movement=np.linalg.norm(shifts[j]-shifts[j-1])
        change=cv.absdiff(gray[j],gray[j-1])[keep>0]
        if movement>16 or (len(change) and np.mean(change)>19):
            ids.extend([j-1,j])
    ids=sorted(set(ids))
    anchors={}
    for j in range(0,len(ids),4):
        group=ids[j:j+4]
        anchors.update(zip(group,predict(session,[frames[i] for i in group],mask)))
    # Make the transition in the unmarked margin only.
    dist=cv.distanceTransform(mask,cv.DIST_L2,3)
    alpha=np.minimum(1,dist/4)[:,:,None]
    index=0
    for i,(detail,confidence) in enumerate(recover_detail(frames,mask)):
        frame=frames[i]
        while index+1<len(ids) and i>=ids[index+1]:index+=1
        lo,hi=ids[index],ids[min(index+1,len(ids)-1)]
        u=(i-lo)/max(1,hi-lo)
        def warp(k):
            dx,dy=shifts[i]-shifts[k]
            return cv.warpAffine(anchors[k],np.float32([[1,0,dx],[0,1,dy]]),(w,h),borderMode=cv.BORDER_REFLECT)
        fill=(1-u)*warp(lo)+u*warp(hi)
        # Match gradients to the actual moving boundary, including at the frame edge.
        fill=refine(frame,fill,mask)
        fill=fill*(1-confidence)+detail*confidence
        yield np.clip(frame*(1-alpha)+fill*alpha,0,255).astype(np.uint8)

def render(src,ff,probe,start,duration,rect,dst):
    info=json.loads(subprocess.check_output([probe,'-v','error','-select_streams','v:0','-show_entries','stream=width,height,avg_frame_rate','-of','json',src]))['streams'][0]
    w,h=info['width'],info['height']
    num,den=map(int,info['avg_frame_rate'].split('/'))
    fps=num/den if num and den else 30
    bottom=rect['y']>.5
    cx=int((rect['x']+rect['width']/2)*w)
    rw=min(w,max(128,int(rect['width']*w*2.8)))
    rh=min(h,max(int(rw*.5),int((rect['height']+min(rect['y'],abs(1-rect['height']-rect['y'])))*h)+36))
    x=max(0,min(cx-rw//2,w-rw))
    y=h-rh if bottom else 0
    mask=np.zeros((rh,rw),np.uint8)
    a=max(0,math.floor(rect['x']*w)-x-2)
    b=math.ceil((rect['x']+rect['width'])*w)-x+3
    row=(1-rect['y']-rect['height'] if bottom else rect['y'])*h
    mask[max(0,int(row)-2):math.ceil(row+rect['height']*h),a:b]=255
    if not mask.any():raise ValueError('Invalid banner region')
    settings=ort.SessionOptions()
    settings.intra_op_num_threads=3
    settings.inter_op_num_threads=1
    session=ort.InferenceSession(str(vendor/'lama.onnx'),settings,providers=['CPUExecutionProvider'])
    args=[ff,'-v','error','-ss',str(start),'-noautorotate','-i',src,'-t',str(duration),'-an','-vf','fps='+str(fps),'-pix_fmt','rgb24','-f','rawvideo','pipe:1']
    out=[ff,'-v','error','-y','-f','rawvideo','-s',f'{w}x{h}','-pix_fmt','rgb24','-r',str(fps),'-i','pipe:0','-ss',str(start),'-t',str(duration),'-i',src,'-map','0:v','-map','1:a:0?','-c:v','libx264','-preset','veryfast','-crf','14','-threads','2','-pix_fmt','yuv420p','-c:a','aac','-b:a','192k','-movflags','+faststart',dst]
    def roi(frame):
        region=frame[y:y+rh,x:x+rw]
        return region[::-1] if bottom else region
    step=max(2,round(fps/5))
    # Bound memory by retaining only the narrow region for each analysis window.
    with subprocess.Popen(args,stdout=subprocess.PIPE) as dec, subprocess.Popen(args,stdout=subprocess.PIPE) as full, subprocess.Popen(out,stdin=subprocess.PIPE) as enc:
        try:
            carry=[]
            while True:
                frames=carry
                while len(frames)<step*15+1:
                    buf=dec.stdout.read(w*h*3)
                    if not buf:break
                    frames.append(roi(np.frombuffer(buf,np.uint8).reshape(h,w,3)).copy())
                if not frames:break
                carry=frames[-1:] if len(frames)==step*15+1 else []
                for i,patch in enumerate(fix(frames,session,mask,step)):
                    if carry and i==len(frames)-1:break
                    frame=np.frombuffer(full.stdout.read(w*h*3),np.uint8).reshape(h,w,3).copy()
                    roi(frame)[:]=patch
                    enc.stdin.write(frame.tobytes())
                if not carry:break
        finally:
            enc.stdin.close()
            for proc in (dec,full):
                if proc.poll() is None: proc.terminate()
        if enc.wait():raise RuntimeError('Could not encode repair')

if __name__=='__main__':
    src,ff,probe,start,length,rect,dst=sys.argv[1:]
    render(src,ff,probe,float(start),float(length),json.loads(rect),dst)
