"""Install pinned MobileSAM ONNX weights. This is never run on a user tap."""
from pathlib import Path
import hashlib
import subprocess
import tempfile

base = 'https://huggingface.co/Acly/MobileSAM/resolve/0d3b403339b4674a82493d5e97964dd78089ddc8/'
target = Path(__file__).resolve().parents[1] / 'raw-vendor' / 'mobilesam'
target.mkdir(exist_ok=True, parents=True)
for name, digest in {
    'yolov8n-seg.onnx':'cb1e689c548b3fa019691c9c1762f38a76276981ce75d31f6c5aae396dbff78b',
    'mobile_sam_image_encoder.onnx': '580f5fb648ea1062c0aabc26217aed56921985f03f0cbbd852bba81d760cc749',
    'sam_mask_decoder_multi.onnx': '8976b90a87ba50a6a72217a5ff994f7d25ce16f2229fcc1ed259e1294c622ffe',
}.items():
    with tempfile.TemporaryDirectory(dir=target) as tmp:
        file = Path(tmp) / name
        model_base = ('https://huggingface.co/mobilint/YOLOv8n-seg/resolve/c0a57c1c4851048fe39a0b0d6523e58c3b435953/'
                      if name == 'yolov8n-seg.onnx' else base)
        subprocess.run(['curl','-fsSL','--retry','2',model_base+name,'-o',str(file)],check=True)
        if hashlib.sha256(file.read_bytes()).hexdigest() != digest:
            raise ValueError('Checksum mismatch for '+name)
        file.replace(target / name)
        print('Verified',name)
