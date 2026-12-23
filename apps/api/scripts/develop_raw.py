"""Debayer a naturally ordered frame sequence into a ProRes master and browser copy."""
from pathlib import Path
import subprocess, sys, json, os
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'raw-vendor'))
os.environ['OMP_NUM_THREADS']='2'
import rawpy
import numpy as np

def develop(folder, opts, ff):
    frames=sorted(folder.glob('*.dng'))
    if not frames:
        raise ValueError('Select at least one camera frame')
    proc=None
    try:
        for frame in frames:
            with rawpy.imread(str(frame)) as raw:
                params=dict(output_bps=16,no_auto_bright=True,output_color=rawpy.ColorSpace.sRGB,
                            gamma=(1,1),use_camera_wb=opts['wb']=='camera',use_auto_wb=opts['wb']=='auto',
                            highlight_mode=rawpy.HighlightMode.Blend if opts['recovery'] else rawpy.HighlightMode.Clip,
                            demosaic_algorithm=rawpy.DemosaicAlgorithm.AHD,half_size=opts['half'])
                rgb=raw.postprocess(**params)
            h,w=rgb.shape[:2]
            h-=h%2; w-=w%2
            if not proc:
                size=(w,h)
                proc=subprocess.Popen([ff,'-v','error','-y','-f','rawvideo','-pix_fmt','rgb48le','-s',f'{w}x{h}',
                  '-r',str(opts['fps']),'-i','pipe:0','-vf','scale=out_color_matrix=bt709','-c:v','prores_ks',
                  '-profile:v','3','-pix_fmt','yuv422p10le','-color_primaries','bt709','-colorspace','bt709',
                  '-color_trc','bt709',str(folder/'master.mov')],stdin=subprocess.PIPE)
            if size!=(w,h):
                raise ValueError('Frame sizes differ')
            # Work in linear light before applying the Rec.709 transfer curve.
            data=rgb[:h,:w].astype('float32')*(2**opts['ev']/65535)
            data*=np.array([opts['red'],opts['green'],opts['blue']],dtype='float32')
            np.clip(data,0,1,out=data)
            encoded=np.where(data<0.018,4.5*data,1.099*np.power(data,0.45)-0.099)
            proc.stdin.write(np.rint(encoded*65535).astype('<u2').tobytes())
    finally:
        if proc:
            proc.stdin.close()
            if proc.wait()!=0: raise RuntimeError('Could not encode master')
    subprocess.run([ff,'-v','error','-y','-i',str(folder/'master.mov'),'-c:v','libx264','-preset','veryfast',
        '-pix_fmt','yuv420p','-crf','17','-movflags','+faststart',str(folder/'edit.mp4')],check=True)

if __name__=='__main__':
    develop(Path(sys.argv[1]),json.loads(sys.argv[2]),sys.argv[3])
