"""Download a pinned LaMa model once, before using local video repair."""
from pathlib import Path
import hashlib, tempfile, subprocess
target=Path(__file__).resolve().parents[1]/'raw-vendor'
target.mkdir(parents=True,exist_ok=True)
url='https://huggingface.co/Carve/LaMa-ONNX/resolve/c3c0c9e468934d62e79c329e35d82dd09ff8c444/lama_fp32.onnx'
with tempfile.TemporaryDirectory(dir=target) as tmp:
    model=Path(tmp)/'lama.onnx'
    subprocess.run(['curl','-fsSL','--retry','2',url,'-o',str(model)],check=True)
    if hashlib.sha256(model.read_bytes()).hexdigest()!='1faef5301d78db7dda502fe59966957ec4b79dd64e16f03ed96913c7a4eb68d6':
        raise ValueError('Invalid LaMa weights')
    model.replace(target/'lama.onnx')
