"""Point-prompted MobileSAM segmentation. Model files are installed separately."""
from pathlib import Path
import cv2 as cv
import numpy as np
import onnxruntime as ort

ROOT = Path(__file__).resolve().parents[1] / 'raw-vendor' / 'mobilesam'


def session(name):
    opts = ort.SessionOptions()
    opts.intra_op_num_threads = 3
    opts.inter_op_num_threads = 1
    return ort.InferenceSession(str(ROOT / name), opts, providers=['CPUExecutionProvider'])


def candidates(rgb, tap):
    h,w = rgb.shape[:2]
    scale = 1024 / max(h,w)
    image = cv.resize(rgb,(round(w*scale),round(h*scale))).astype(np.float32)
    embedding = session('mobile_sam_image_encoder.onnx').run(None, {'input_image':image})[0]
    point = np.minimum(np.array(tap)*[w,h], [w-1,h-1])
    feed = {
        'image_embeddings':embedding,
        'point_coords':np.array([[point*scale,[0,0]]],np.float32),
        'point_labels':np.array([[1,-1]],np.float32),
        'mask_input':np.zeros((1,1,256,256),np.float32),
        'has_mask_input':np.zeros(1,np.float32),
        'orig_im_size':np.array([h,w],np.float32)
    }
    masks,scores = session('sam_mask_decoder_multi.onnx').run(['masks','iou_predictions'],feed)
    for mask,score in zip(masks[0],scores[0]):
        binary = cv.morphologyEx((mask>0).astype(np.uint8),cv.MORPH_CLOSE,np.ones((3,3),np.uint8))
        contours,_ = cv.findContours(binary,cv.RETR_EXTERNAL,cv.CHAIN_APPROX_SIMPLE)
        for contour in contours:
            if cv.pointPolygonTest(contour,tuple(point),False)<0:
                continue
            area = cv.contourArea(contour)/(w*h)
            if .0006 < area < .90:
                yield float(score),area,contour


def segment(rgb, tap):
    choices = list(candidates(rgb,tap))
    if not choices:
        return None
    # Prefer a confident whole subject over a small part with a similar score.
    score,area,contour = max(choices,key=lambda c:c[0]+.055*np.log(c[1]))
    if score < .42:
        return None
    epsilon = .0015*cv.arcLength(contour,True)
    poly = cv.approxPolyDP(contour,epsilon,True)
    while len(poly)>48:
        epsilon *= 1.2
        poly = cv.approxPolyDP(contour,epsilon,True)
    return poly[:,0].astype(float) if len(poly)>=3 else None
