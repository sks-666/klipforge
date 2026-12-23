"""Locate a reaction using local AudioSet inference and frame differences."""
import json
import subprocess
import sys
from live_moments import np, scores

ff, source, offset, length = sys.argv[1:]
duration = float(length)


def decode(*args):
    return subprocess.check_output([
        ff, '-nostdin', '-v', 'error', '-ss', offset, '-t', length, '-i', source,
        *args, 'pipe:1'
    ], stderr=subprocess.DEVNULL)


frames = np.frombuffer(decode('-an', '-vf', 'fps=4,scale=64:36', '-pix_fmt', 'gray',
                              '-f', 'rawvideo'), dtype=np.uint8).reshape(-1, 36, 64)
motion = np.abs(np.diff(frames.astype(np.float32), axis=0)).mean(axis=(1, 2))
best = (0, duration * .55, 'quiet')
if len(motion) and motion.max() > 8:
    best = (.15, (int(motion.argmax()) + 1) / 4, 'motion')

try:
    audio = decode('-vn', '-ac', '1', '-ar', '16000', '-f', 's16le')
except subprocess.CalledProcessError:
    audio = b''

samples = np.frombuffer(audio, dtype='<i2')
# Bound inference memory even when a stream has produced a long scene.
for start in range(0, len(samples), 16000 * 24):
    chunk = samples[start:start + 16000 * 25]
    if len(chunk) < 15600:
        continue
    events = scores(chunk)
    for i, row in enumerate(events):
        t = start / 16000 + .48 * (i + 1)
        if t >= duration:
            continue
        nearby = motion[max(0, int(t * 4) - 6):int(t * 4) + 2]
        action = min(1, float(nearby.max()) / 38) if len(nearby) else 0
        for kind, confidence, weight in [
            ('laugh', max(row[13:19]), 3.5),
            ('shout', max(row[6:11]), 1.6),
            ('fight', max(row[420:424]), .85)
        ]:
            score = float(confidence) * weight + .12 * action
            if confidence > .08 and score > best[0]:
                best = (score, t, kind)

_, moment, kind = best
print(json.dumps(dict(moment=moment, kind=kind)))
