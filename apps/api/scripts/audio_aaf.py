"""Package the two time-aligned stereo stems into an embedded PCM AAF."""
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'vendor'))
import aaf2

def package(destination, base, effects):
    durations = []
    with aaf2.open(destination, 'w') as doc:
        sequence = doc.create.CompositionMob('KlipForge audio mix')
        doc.content.mobs.append(sequence)
        for label, filename in [('A1 source', base), ('A2-A4 added audio', effects)]:
            master = doc.create.MasterMob(label)
            doc.content.mobs.append(master)
            slot = master.import_audio_essence(filename, edit_rate=48000)
            track = sequence.create_sound_slot(edit_rate=48000)
            track.name = label
            clip = master.create_source_clip(slot.slot_id, media_kind='sound')
            track.segment.components.append(clip)
            track.segment.length = clip.length
            durations.append(clip.length)
    with aaf2.open(destination, 'r') as doc:
        result = next(doc.content.compositionmobs())
        if [track.segment.length for track in result.slots] != durations or min(durations) <= 0:
            raise ValueError('Audio track verification failed')

if __name__ == '__main__':
    package(*sys.argv[1:])
