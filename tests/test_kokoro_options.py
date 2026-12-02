import io
import json
import unittest
from unittest import mock
from test_kokoro_speak import load


class OptionsTests(unittest.TestCase):
    def setUp(self):
        self.m = load()

    def test_invalid_options_before_runtime(self):
        for options in [None, [], {'bad': 'x'}, {'voice': ''}, {'voice': 'x' * 129},
                        {'voice': 'x\n'}, {'language': 'zz'}, {'language': 'en-us\x00'}]:
            with self.subTest(options=options):
                calls, events = [], []
                rc = self.m.run(io.BytesIO(json.dumps({'text': 'x', 'options': options}).encode()),
                                runtime_fn=lambda **kw: calls.append(kw), emit_fn=events.append)
                self.assertEqual((rc, calls, events), (1, [], [{'type': 'error'}]))

    def test_alternative_voice_and_language(self):
        class Tokenizer:
            vocab = set(' file')
            def phonemize(self, text, lang):
                self.called = (text, lang)
                return text
        class Engine:
            def __init__(self): self.tokenizer = Tokenizer()
            def get_voices(self): return ['af_heart']
            def create(self, text, **kwargs):
                self.called = (text, kwargs)
                return [0.25], 24000
        engine = Engine()
        events, played = [], []
        with mock.patch.object(self.m, 'load_lexicon', side_effect=AssertionError('Italian lexicon used')):
            rc = self.m.run(io.BytesIO(b'{"text":"**file**","options":{"voice":"af_heart","language":"en-us"}}'),
                runtime_fn=lambda **kw: engine, player=played.append, emit_fn=events.append)
        self.assertEqual(rc, 0, events)
        self.assertEqual(engine.tokenizer.called, ('file', 'en-us'))
        self.assertEqual(engine.called, ('file', {'voice':'af_heart','lang':'en-us','speed':1.0,'is_phonemes':True}))
        self.assertEqual(len(played), 1)

    def test_unavailable_voice_and_batch(self):
        class Engine:
            def get_voices(self): return ['other']
        events, played = [], []
        rc = self.m.run(io.BytesIO(b'{"text":"x","options":{"voice":"missing"}}'),
                        runtime_fn=lambda **kw: Engine(), player=played.append, emit_fn=events.append)
        self.assertEqual((rc, played), (1, []))
        events, calls = [], []
        class Available:
            def get_voices(self): return ['im_nicola']
        def synth(engine, text, **kw):
            calls.append((text, kw))
            return [0.25], 24000
        rc = self.m.run(io.BytesIO(b'{"segments":["a","b"],"options":{}}'),
                        runtime_fn=lambda **kw: Available(), synth_fn=synth,
                        player=lambda wav: None, emit_fn=events.append)
        self.assertEqual(rc, 0, events)
        self.assertEqual(calls, [('a', {'voice':'im_nicola','language':'it'}), ('b', {'voice':'im_nicola','language':'it'})])
        self.assertEqual(events[-1], {'type':'done'})
