import unittest
from live_moments import matches, classify, np

class Moments(unittest.TestCase):
    def test_phrase(self):
        self.assertTrue(matches('That was, AMAZING!', 'was amazing'))
        self.assertFalse(matches('skilled','kill'))
        self.assertFalse(matches('one more shot','one shot'))

    def test_laughter(self):
        scores=np.zeros((10,521))
        audio=np.zeros(80000,np.int16)
        opts=dict(funny=True,fight=False)
        scores[2,13]=.21
        self.assertIsNone(classify(audio,scores,opts,None))
        scores[3,15]=.29
        self.assertEqual(classify(audio,scores,opts,None),'Funny reaction')

    def test_static_gunfire(self):
        scores=np.zeros((10,521))
        scores[:,421]=.8
        audio=np.zeros(80000,np.int16)
        opts=dict(funny=False,fight=True)
        self.assertIsNone(classify(audio,scores,opts,lambda:np.zeros((25,20,20))))
        self.assertEqual(classify(audio,scores,opts,lambda:np.arange(25)[:,None,None]*25),'Intense fight')
if __name__=='__main__':unittest.main()
