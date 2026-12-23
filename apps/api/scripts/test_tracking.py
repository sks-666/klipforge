"""Offline smoke tests for point selection, bidirectional tracking and confidence loss."""
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from track import track, step, np, cv


class TrackingTests(unittest.TestCase):
    def test_shape_alignment(self):
        from adaptive_track import sample
        boundary = np.array([[0,0],[50,0],[50,50],[0,50]])
        original = sample(boundary)
        moved = sample(np.roll(boundary[::-1],1,axis=0)+[10,1],previous=original)
        np.testing.assert_allclose(moved,original+[10,1])

    def test_reject_distractor_then_recover(self):
        from adaptive_track import Follower, sample
        boundary = np.array([[10,10],[40,10],[40,90],[10,90]])
        class Detector:
            def detect(self,rgb):
                yield 0,.95,boundary
        frame = np.full((100,100,3),[160,20,20],np.uint8)
        seed = sample(boundary)
        tracker = Follower(Detector(),frame,seed,seed,True)
        wrong = np.full_like(frame,[20,70,180])
        tracker.advance(wrong,wrong[:,:,0],None,True)
        self.assertTrue(tracker.hidden)
        tracker.advance(frame,frame[:,:,0],None,True)
        self.assertFalse(tracker.hidden)
        np.testing.assert_allclose(tracker.current,seed)

    def test_flat_frame_stops(self):
        plain = np.zeros((180,320),np.uint8)
        points = np.array([[80,30],[170,30],[170,130],[80,130]],float)
        self.assertIsNone(step(plain,plain,points))

    def test_tap_and_reverse(self):
        ff = shutil.which('ffmpeg') or '/usr/local/bin/ffmpeg'
        with tempfile.TemporaryDirectory() as folder:
            path = str(Path(folder)/'target.mp4')
            subprocess.run([ff,'-v','error','-f','lavfi','-i','color=c=0x172136:s=640x360:r=24:d=2',
                            '-f','lavfi','-i','testsrc2=s=150x120:r=24:d=2','-filter_complex',
                            "[1:v]trim=end_frame=1,tpad=stop_mode=clone:stop=47[patch];[0:v][patch]overlay=x='80+2*n':y=120",
                            '-c:v','libx264','-pix_fmt','yuv420p',path],check=True)
            base = dict(size=[640,360],fps=24,stride=2,frames=36)
            keys = track(path,ff,dict(base,start=0,tap=[.24,.5]))
            self.assertEqual(keys[0]['frame'],0)
            self.assertEqual(keys[-1]['frame'],36)
            seed = np.array(keys[0]['points'])
            self.assertGreater(np.ptp(seed[:,0]),.2)
            moved = np.array(keys[-1]['points'])
            np.testing.assert_allclose((moved-seed).mean(axis=0),[72/640,0],atol=.004)
            back = track(path,ff,dict(base,start=1.5,points=moved.tolist(),reverse=True))
            self.assertEqual(back[-1]['frame'],36)
            np.testing.assert_allclose(back[-1]['points'],seed,atol=.004)


if __name__ == '__main__':
    unittest.main()
