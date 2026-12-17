import importlib.util
import io
import json
import math
import pathlib
import subprocess
import sys
import unittest
from unittest import mock
import wave

PATH = pathlib.Path(__file__).resolve().parents[1] / 'spike' / 'kokoro-speak.py'

def load():
    spec = importlib.util.spec_from_file_location('kokoro_speak', PATH)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module

class SpeakTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.m = load()

    def run_request(self, data, synth_only=False, audio=([0.25, -0.5], 24000)):
        events, calls = [], []
        def runtime():
            calls.append('runtime')
            return object()
        def synth(engine, text):
            calls.append(('synth', text))
            return audio
        def play(wav):
            self.assertEqual(events[-1], {'type': 'speaking'})
            with wave.open(io.BytesIO(wav), 'rb') as w:
                self.assertGreater(w.getnframes(), 0)
            calls.append(('play', wav))
        result = self.m.run(io.BytesIO(data), synth_only, runtime, synth, play, events.append)
        return result, events, calls

    def test_shipped_lexicon_has_uniform_provenance(self):
        data = json.loads((PATH.parents[1] / 'resources' / 'pronunciation' / 'lexicon.json').read_text(encoding='utf-8'))
        spoken_forms = {
            'file': 'file', 'json': 'Jason', '\\': 'backslash',
            'roadmap': 'roadmap', 'bug': 'bug', 'packaging': 'packaging',
            'setup': 'setup', 'cache': 'cash', 'github': 'GitHub',
            'installation': 'installation', 'steering': 'steering',
            'voice': 'voice', 'repository': 'repository',
            'lock file': 'lock file', 'lockfile': 'lock file', 'manifest': 'manifest',
            'fixture': 'fixture', 'node': 'Node', 'stdout': 'standard out',
            'parser': 'parser', 'suite': 'suite', 'backend': 'backend', 'python': 'Python',
            'acknowledgement': 'acknowledgement', 'loader': 'loader',
            'voicebridge': 'Voice Bridge', 'agents': 'agents', 'vault': 'vault', 'pipeline': 'pipeline',
        }
        self.assertEqual(set(data['entries']), set(spoken_forms))
        for term, entry in data['entries'].items():
            with self.subTest(term=term):
                self.assertEqual(set(entry), {'phonemes', 'status', 'provenance'})
                if term in {'fixture', 'node', 'stdout', 'parser', 'suite', 'backend', 'python',
                            'acknowledgement', 'loader', 'voicebridge', 'agents', 'vault', 'pipeline'}:
                    self.assertEqual(entry['status'], 'candidate')
                provenance = entry['provenance']
                self.assertIsInstance(provenance, dict)
                self.assertEqual({key: provenance[key] for key in ('kind', 'text', 'language')},
                                 {'kind': 'say', 'text': spoken_forms[term], 'language': 'en-us'})
                self.assertLessEqual(set(provenance), {'kind', 'text', 'language', 'note'})
                if 'note' in provenance:
                    self.assertIsInstance(provenance['note'], str)
                    self.assertTrue(provenance['note'].strip())

    def test_shipped_lexicon_is_used_case_insensitively_without_mutating_text(self):
        lex = self.m.load_lexicon()
        self.assertEqual(set(lex), {'file', 'json', '\\', 'packaging', 'setup', 'cache', 'github', 'roadmap', 'bug', 'installation', 'steering', 'voice', 'repository', 'lock file', 'lockfile', 'manifest', 'fixture', 'node', 'stdout', 'parser', 'suite', 'backend', 'python', 'acknowledgement', 'loader', 'voicebridge', 'agents', 'vault', 'pipeline'})
        text = 'FILE JSON \\ PACKAGING Setup CACHE GitHub ROADMAP Bug Installation STEERING VOICE Repository LOCK FILE Lockfile Manifest FiXtUrE Node STDOUT Parser SUITE Backend Python Acknowledgement LOADER VoiceBridge AGENTS.md VaUlT PiPeLiNe pi-voice-bridge'
        original = text
        class Tokenizer:
            vocab = set(''.join(lex.values()) + ' ')
            def phonemize(self, value, lang):
                return ' ' if value.isspace() else ''
        class Engine:
            tokenizer = Tokenizer()
            def create(self, phonemes, **kwargs):
                return phonemes, 24000
        phonemes, rate = self.m.synthesize(Engine(), text)
        self.assertEqual(text, original)
        self.assertEqual(rate, 24000)
        for value in lex.values():
            self.assertIn(value, phonemes)

    def test_injected_timing_single_and_batch(self):
        for data, expected in ((b'{"text":"one"}', [60]),
                               (b'{"segments":["one","two"]}', [60, 60])):
            with self.subTest(data=data):
                now, events, metrics, order = [0], [], [], []
                def runtime():
                    now[0] += 1000
                    return object()
                def synth(engine, text):
                    now[0] += 10
                    return [0.25], 24000
                encode = self.m.encode_wav
                def encoding(audio, rate):
                    now[0] += 20
                    return encode(audio, rate)
                def emit(event):
                    events.append(event)
                    if event['type'] == 'speaking':
                        now[0] += 30
                def player(wav):
                    order.append('player')
                    now[0] += 500
                def sink(name, value):
                    order.append('sink')
                    metrics.append((name, value))
                with mock.patch.object(self.m, 'encode_wav', side_effect=encoding):
                    rc = self.m.run(io.BytesIO(data), runtime_fn=runtime, synth_fn=synth,
                        player=player, emit_fn=emit, clock_fn=lambda: now[0] / 1000,
                        duration_sink=sink)
                self.assertEqual(rc, 0)
                self.assertEqual([name for name, value in metrics], ['synthesisToPlayerMs'] * len(expected))
                for (_, value), milliseconds in zip(metrics, expected):
                    self.assertAlmostEqual(value, milliseconds)
                self.assertEqual(order, ['player', 'sink'] * len(expected))
                self.assertEqual(events[-1], {'type': 'done'})

    def test_invalid_clock_samples_do_not_publish_durations(self):
        for start, end in [(3, 1), (0, math.nan), (0, math.inf), (-1e308, 1e308)]:
            times, metrics = iter([start, end]), []
            rc = self.m.run(io.BytesIO(b'{"text":"ok"}'), runtime_fn=object,
                synth_fn=lambda *args: ([0.25], 24000), player=lambda wav: None,
                emit_fn=lambda event: None, clock_fn=lambda: next(times),
                duration_sink=lambda *args: metrics.append(args))
            self.assertEqual(rc, 0)
            self.assertEqual(metrics, [])

    def test_timing_failures_do_not_change_results(self):
        def fail(*args):
            raise RuntimeError('private')
        for failure in ('clock_start', 'clock_end', 'sink', 'player', 'synth', 'speaking', 'encoding', 'synth_only'):
            with self.subTest(failure=failure):
                events, metrics, calls, ticks = [], [], [], [0]
                def clock():
                    ticks[0] += 1
                    if failure == 'clock_start' or (failure == 'clock_end' and ticks[0] == 2):
                        fail()
                    return ticks[0]
                def synth(engine, text):
                    if failure == 'synth': fail()
                    return ([0] if failure == 'encoding' else [0.25]), 24000
                def emit(event):
                    if failure == 'speaking' and event['type'] == 'speaking': fail()
                    events.append(event)
                def player(wav):
                    calls.append('player')
                    if failure == 'player': fail()
                def sink(name, value):
                    if failure == 'sink': fail()
                    metrics.append((name, value))
                rc = self.m.run(io.BytesIO(b'{"text":"private"}'), failure == 'synth_only',
                    runtime_fn=lambda: object(), synth_fn=synth, player=player, emit_fn=emit,
                    clock_fn=clock, duration_sink=sink)
                self.assertEqual(rc, 1 if failure in ('player', 'synth', 'speaking', 'encoding') else 0)
                self.assertEqual(events[-1]['type'], 'error' if rc else ('validated' if failure == 'synth_only' else 'done'))
                self.assertEqual(bool(metrics), failure == 'player')
                self.assertEqual(bool(calls), failure not in ('synth', 'speaking', 'encoding', 'synth_only'))
                if failure == 'synth_only': self.assertEqual(ticks[0], 0)
                self.assertNotIn('private', repr(events))

    def test_batch_sequence_and_failure(self):
        events, calls = [], []
        def runtime():
            calls.append('runtime')
            return object()
        def synth(engine, text):
            calls.append(text)
            return [0.25], 24000
        def player(wav):
            calls.append('play')
            self.assertEqual(events[-1]['type'], 'speaking')
            if calls.count('play') == 2:
                raise ValueError('play failed')
        data = b'{"segments":["uno","due"]}'
        rc = self.m.run(io.BytesIO(data), runtime_fn=runtime, synth_fn=synth, player=player, emit_fn=events.append)
        self.assertEqual(rc, 1)
        self.assertEqual(calls, ['runtime', 'uno', 'play', 'due', 'play'])
        self.assertEqual(events, [{'type':'synthesizing'}, {'type':'speaking','index':0}, {'type':'segment-done','index':0}, {'type':'speaking','index':1}, {'type':'error'}])
        events.clear()
        rc = self.m.run(io.BytesIO(data), runtime_fn=runtime, synth_fn=synth, player=lambda wav: None, emit_fn=events.append)
        self.assertEqual(rc, 0)
        self.assertEqual(events, [{'type':'synthesizing'}, {'type':'speaking','index':0}, {'type':'segment-done','index':0}, {'type':'speaking','index':1}, {'type':'segment-done','index':1}, {'type':'done'}])
        events.clear()
        rc = self.m.run(io.BytesIO(data), True, runtime_fn=runtime, synth_fn=synth, player=player, emit_fn=events.append)
        self.assertEqual((rc, events), (1, [{'type':'error'}]))
        for bad in [b'{"segments":[]}', b'{"segments":[1]}', b'{"segments":["x"],"extra":1}', b'{"segments":["x"],"segments":["y"]}', b'{"segments":["\\u0000"]}']:
            with self.assertRaises(ValueError):
                self.m.read_request(io.BytesIO(bad))

    def test_requested_english_terms_preserve_literal_spans_and_word_boundaries(self):
        lex = self.m.load_lexicon()
        self.assertEqual(lex['lock file'], lex['lockfile'])
        spec = importlib.util.spec_from_file_location('pronunciation_mapping', PATH.with_name('kokoro_pronunciation.py'))
        helper = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(helper)
        vocab = set('Z ' + ''.join(lex.values()))
        native = lambda value: ' ' if value.isspace() else 'Z'
        text = 'VOICE, repository; lock file, LOCKFILE e manifest; FiXtUrE Node STDOUT Parser SUITE Backend Python Acknowledgement LOADER VoiceBridge AGENTS.md VaUlT PiPeLiNe in pi-voice-bridge.'
        original = text
        _, parts = helper.prepare(text, native, vocab, lex)
        self.assertEqual(text, original)
        self.assertEqual(''.join(part['raw'] for part in parts), original)
        selected = [part for part in parts if part['kind'] == 'override']
        self.assertEqual([part['raw'] for part in selected], ['VOICE', 'repository', 'lock file', 'LOCKFILE', 'manifest', 'FiXtUrE', 'Node', 'STDOUT', 'Parser', 'SUITE', 'Backend', 'Python', 'Acknowledgement', 'LOADER', 'VoiceBridge', 'AGENTS', 'VaUlT', 'PiPeLiNe', 'voice'])
        for part in selected:
            self.assertEqual(text[part['start']:part['end']], part['raw'])
            self.assertEqual(part['phonemes'], lex[part['raw'].lower()])
        negative = 'invoice repositoryX submanifest lockfiles voiceover'
        _, untouched = helper.prepare(negative, native, vocab, lex)
        self.assertFalse(any(part['kind'] == 'override' for part in untouched))
        self.assertEqual(''.join(part['raw'] for part in untouched), negative)

    def test_new_english_terms_do_not_match_inside_words(self):
        lex = self.m.load_lexicon()
        spec = importlib.util.spec_from_file_location('pronunciation_boundaries', PATH.with_name('kokoro_pronunciation.py'))
        helper = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(helper)
        vocab = set('Z ' + ''.join(lex.values()))
        native = lambda value: ' ' if value.isspace() else 'Z'
        for term in ('fixture', 'node', 'stdout', 'parser', 'suite', 'backend', 'python',
                     'acknowledgement', 'loader', 'voicebridge', 'agents', 'vault', 'pipeline'):
            with self.subTest(term=term):
                text = f'x{term} {term}x _{term} {term}_ é{term} {term}é'
                _, parts = helper.prepare(text, native, vocab, lex)
                self.assertEqual(''.join(part['raw'] for part in parts), text)
                self.assertFalse(any(part['kind'] == 'override' for part in parts))

    def test_valid_and_wav(self):
        text = 'file JSON \\ e\r\nparole'
        result, events, calls = self.run_request(json.dumps({'text': text}).encode())
        self.assertEqual(result, 0)
        self.assertEqual(events, [{'type':'synthesizing'}, {'type':'speaking'}, {'type':'done'}])
        self.assertEqual(calls[1], ('synth', text))
        with wave.open(io.BytesIO(calls[2][1]), 'rb') as w:
            self.assertEqual((w.getnchannels(), w.getsampwidth(), w.getframerate(), w.getnframes()), (1, 2, 24000, 2))
            self.assertEqual(w.readframes(2), b'\xff\x1f\x01\xc0')

    def test_production_player_on_installed_python_without_audio(self):
        import winsound
        events = []
        # Exercise the production default player, not an injected replacement.
        # Only the final OS call is intercepted: no synthesis or actual sound.
        with mock.patch.object(winsound, 'PlaySound') as native:
            rc = self.m.run(io.BytesIO(b'{"text":"ciao"}'),
                runtime_fn=lambda: object(), synth_fn=lambda engine, text: ([0.25, -0.5], 24000),
                emit_fn=events.append)
        self.assertEqual(rc, 0, events)
        self.assertEqual(events, [{'type':'synthesizing'}, {'type':'speaking'}, {'type':'done'}])
        native.assert_called_once()
        wav, flags = native.call_args.args
        self.assertEqual(flags, 0x16)  # MEMORY | NODEFAULT | NOSTOP; synchronous is zero.
        self.assertFalse(flags & winsound.SND_ASYNC)
        with wave.open(io.BytesIO(wav), 'rb') as w:
            self.assertEqual((w.getnchannels(), w.getsampwidth(), w.getframerate(), w.getnframes()), (1, 2, 24000, 2))

    def test_synthesis_only(self):
        rc, events, calls = self.run_request(b'{"text":"ciao"}', True)
        self.assertEqual(rc, 0)
        self.assertEqual(events, [{'type':'synthesizing'}, {'type':'validated','sampleRate':24000,'frames':2}])
        self.assertEqual(len(calls), 2)

    def test_invalid_before_engine(self):
        bad = [b'', b'\xff', b'{}', b'{"text":1}', b'{"text":""}', b'{"text":" "}',
               b'{"text":"x","extra":0}', b'{"text":"x","text":"y"}',
               b'{"text":"\\u0000"}', b'{"text":"\\u007f"}',
               json.dumps({'text':'x'*4097}).encode(), b' '*32769]
        for data in bad:
            with self.subTest(data=data[:60]):
                rc, events, calls = self.run_request(data)
                self.assertEqual((rc, events, calls), (1, [{'type':'error'}], []))

    def test_bounds(self):
        self.assertEqual(self.run_request(json.dumps({'text':'x'*4096}).encode())[0], 0)
        data = b'{"text":"x"}' + b' '*(32768-len(b'{"text":"x"}'))
        self.assertEqual(self.run_request(data)[0], 0)
        self.assertEqual(self.run_request(data+b' ')[0], 1)

    def test_bad_audio(self):
        class WrongShape(list): ndim = 2
        for audio in [([],24000), ([0,0],24000), ([1.0],24000), ([-1.0],24000),
                      ([float('nan')],24000), ([float('inf')],24000),
                      ([0.5],22050), (WrongShape([0.2]),24000), ([0.000000001],24000)]:
            with self.subTest(audio=audio):
                rc, events, calls = self.run_request(b'{"text":"a"}', audio=audio)
                self.assertEqual(rc, 1)
                self.assertEqual(events, [{'type':'synthesizing'}, {'type':'error'}])
                self.assertEqual(len(calls), 2)
        class Huge:
            ndim = 1
            def __len__(self): return 7200001
            def __iter__(self): raise AssertionError('must reject before iterating')
        self.assertEqual(self.run_request(b'{"text":"a"}', audio=(Huge(),24000))[0], 1)

    def test_max_frames_accepted(self):
        import itertools
        class Maximum:
            ndim = 1
            def __len__(self): return 7200000
            def __iter__(self): return itertools.repeat(0.25, len(self))
        wav, frames = self.m.encode_wav(Maximum(), 24000)
        self.assertEqual(frames, 7200000)
        self.assertEqual(len(wav), 14400044)

    def test_engine_and_player_errors(self):
        for position in ('runtime', 'synth', 'play'):
            events = []
            def fail(*args): raise RuntimeError('secret')
            rc = self.m.run(io.BytesIO(b'{"text":"secret"}'), False,
                fail if position == 'runtime' else lambda: None,
                fail if position == 'synth' else lambda e,t: ([0.1],24000),
                fail if position == 'play' else lambda w: None, events.append)
            self.assertEqual(rc, 1)
            self.assertEqual(events[-1], {'type':'error'})
            self.assertNotIn('secret', repr(events))
            self.assertEqual('speaking' in [x['type'] for x in events], position == 'play')

    def test_bold_normalization_and_preservation(self):
        cases = {
            '**hello**': 'hello',
            'A **hello, world!** B': 'A hello, world! B',
            '**one****two**': 'onetwo',
            '**a\nb**': 'a\nb',
            '** a\nb **': '** a\nb **',
            '2 ** 3 e 4 ** 5': '2 ** 3 e 4 ** 5',
            '**usa `file` qui**': 'usa `file` qui',
            '**`file`**': '`file`',
            '**usa `**code**` qui**': 'usa `**code**` qui',
            'plain ordinary text': 'plain ordinary text',
            '2 ** 3': '2 ** 3',
            '**unfinished': '**unfinished',
            r'\**literal**': r'\**literal**',
            r'**literal\**': r'**literal\**',
            '`**code**` and **prose**': '`**code**` and prose',
            '```python\n**code**\n``` **prose**': '```python\n**code**\n``` prose',
        }
        for source, expected in cases.items():
            with self.subTest(source=source):
                self.assertEqual(self.m.normalize_speech(source), expected)

    def test_empty_after_normalization_rejected_before_engine(self):
        self.assertEqual(self.m.normalize_speech('** **'), '** **')
        with mock.patch.object(self.m, 'normalize_speech', return_value=' \n '):
            rc, events, calls = self.run_request(b'{"text":"example"}')
        self.assertEqual((rc, events, calls), (1, [{'type':'error'}], []))
        # The original input limit applies before removing delimiters.
        rc, events, calls = self.run_request(json.dumps({'text': '**' + 'x' * 4093 + '**'}).encode())
        self.assertEqual((rc, events, calls), (1, [{'type':'error'}], []))

    def test_bold_synthesis_helper_and_original_input(self):
        class Tokenizer:
            vocab = set(' abcdefghijklmnopqrstuvwxyzˈɪʒæəʃɹʊʌɡ.,ŋɛɾ')
            def __init__(self): self.inputs = []
            def phonemize(self, text, lang):
                self.inputs.append((text, lang))
                return text
        class Fake:
            def __init__(self): self.tokenizer = Tokenizer()
            def create(self, phonemes, **kw):
                self.called = (phonemes, kw)
                return [0.1], 24000
        k = Fake()
        original = 'pre **packaging setup file JSON** post'
        self.m.synthesize(k, original)
        self.assertEqual(original, 'pre **packaging setup file JSON** post')
        self.assertEqual(k.called[0], 'pre pˈækɪdʒɪŋ sˈɛɾʌp fˈaɪl dʒˈeɪsən post')
        self.assertTrue(all('**' not in text and lang == 'it' for text, lang in k.tokenizer.inputs))
        self.assertTrue(k.called[1]['is_phonemes'])

    def test_helper_integration(self):
        class Tokenizer:
            vocab = set(' abcdefghijklmnopqrstuvwxyzˈɪʒæɪəʃɹʊ\\')
            def phonemize(self, text, lang):
                self.last_lang = lang
                return 'abc' if text.strip() else ''
        class Fake:
            tokenizer = Tokenizer()
            def create(self, phonemes, **kw):
                self.called = phonemes, kw
                return [0.1], 24000
        k = Fake()
        self.m.synthesize(k, r'ordinary file JSON \\')
        self.assertIn('abc', k.called[0])
        self.assertIn('fˈaɪl', k.called[0])
        self.assertIn('dʒˈeɪsən', k.called[0])
        self.assertIn('bˈækslæʃ', k.called[0])
        self.assertEqual(k.called[1], {'voice':'im_nicola','lang':'it','speed':1.0,'is_phonemes':True})

    def test_cli_help_invalid_unknown(self):
        for args, data, rc, expected in [(['--help'], b'', 0, None), ([], b'not json', 1, {'type':'error'}), (['--bogus'], b'', 1, {'type':'error'})]:
            p = subprocess.run([sys.executable, '-I', '-B', '-X', 'utf8', str(PATH), *args], input=data, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            self.assertEqual(p.returncode, rc, p.stderr)
            if expected is not None:
                self.assertEqual(json.loads(p.stdout), expected)
                self.assertEqual(p.stderr, b'')

if __name__ == '__main__': unittest.main()
