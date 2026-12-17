"""One local Kokoro reply, with an in-memory Windows PCM WAV transport."""
import array
import contextlib
import ctypes
import ctypes.util
import hashlib
import importlib.util
import io
import json
import math
import os
from pathlib import Path
import sys
import time
import unicodedata
import wave

ROOT = Path(__file__).resolve().parent.parent
CACHE = Path(os.environ.get('PI_VOICE_KOKORO_DIR', ROOT / '.cache' / 'kokoro'))
if not CACHE.is_absolute():
    raise ValueError('PI_VOICE_KOKORO_DIR must be absolute')
MAX_INPUT = 32768
MAX_TEXT = 4096
RATE = 24000
MAX_FRAMES = RATE * 300
PINS = (
    ('kokoro-v1.0.onnx', 325505369, 'beb0d1848dee9a49da392cc3df26958d46cfa35d321edf434f52949153f0df3a'),
    ('voices-v1.0.bin', 28214398, 'bca610b8308e8d99f32e6fe4197e7ec01679264efed0cac9140fe9c29f1fbf7d'),
)


def read_request(stream):
    raw = stream.read(MAX_INPUT + 1)
    if len(raw) > MAX_INPUT:
        raise ValueError('input too large')
    def pairs(items):
        result = {}
        for key, value in items:
            if key in result:
                raise ValueError('duplicate key')
            result[key] = value
        return result
    obj = json.loads(raw.decode('utf-8', 'strict'), object_pairs_hook=pairs)
    if not isinstance(obj, dict):
        raise ValueError('invalid request')
    if 'options' in obj:
        options = obj['options']
        if not isinstance(options, dict) or set(options) - {'voice', 'language'}:
            raise ValueError('invalid options')
        for value in options.values():
            if not isinstance(value, str) or not value.strip() or len(value) > 128 or any(unicodedata.category(c) in ('Cc', 'Cs') for c in value):
                raise ValueError('invalid option value')
        if options.get('language', 'it') not in ('it', 'en-us', 'en-gb'):
            raise ValueError('unsupported language')
    keys = set(obj) - {'options'}
    if keys == {'text'}:
        texts, limit = [obj['text']], MAX_TEXT
    elif keys == {'segments'} and isinstance(obj['segments'], list) and 1 <= len(obj['segments']) <= 16:
        texts, limit = obj['segments'], 512
    else:
        raise ValueError('invalid request')
    for text in texts:
        if not isinstance(text, str) or not text.strip() or (len(text) if limit == MAX_TEXT else len(text.encode('utf-16-le', 'surrogatepass')) // 2) > limit:
            raise ValueError('invalid text length')
        if any((unicodedata.category(c) == 'Cc' and c not in '\n\t\r') or unicodedata.category(c) == 'Cs' for c in text):
            raise ValueError('invalid control')
    return obj


def read_input(stream):
    obj = read_request(stream)
    if set(obj) != {'text'}:
        raise ValueError('invalid request')
    return obj['text']


def runtime(*, voice='im_nicola', language='it'):
    # Verify fixed local files before loading either the runtime or model.
    model_paths = []
    for name, size, expected in PINS:
        path = (CACHE / 'models' / name).resolve()
        if not path.is_relative_to(CACHE.resolve()) or not path.is_file() or path.stat().st_size != size:
            raise ValueError('invalid model')
        with path.open('rb') as f:
            actual = hashlib.file_digest(f, 'sha256').hexdigest()
        if actual != expected:
            raise ValueError('invalid model hash')
        model_paths.append(path)
    os.environ.pop('PHONEMIZER_ESPEAK_LIBRARY', None)
    import espeakng_loader
    lib = Path(espeakng_loader.get_library_path()).resolve()
    data = Path(espeakng_loader.get_data_path()).resolve()
    if not lib.is_relative_to(CACHE.resolve()) or not data.is_relative_to(CACHE.resolve()) or not lib.is_file() or not data.is_dir():
        raise ValueError('invalid bundled espeak')
    ctypes.CDLL(str(lib))
    def no_fallback(*args, **kwargs):
        raise RuntimeError('global espeak fallback forbidden')
    ctypes.util.find_library = no_fallback
    import onnxruntime as ort
    from kokoro_onnx import Kokoro
    from kokoro_onnx.config import EspeakConfig
    session = ort.InferenceSession(str(model_paths[0]), providers=['CPUExecutionProvider'])
    if session.get_providers() != ['CPUExecutionProvider']:
        raise ValueError('invalid providers')
    engine = Kokoro.from_session(session, str(model_paths[1]), espeak_config=EspeakConfig(lib_path=str(lib), data_path=str(data)))
    if voice not in engine.get_voices():
        raise ValueError('voice unavailable')
    return engine


def normalize_speech(text):
    """Remove simple paired ** delimiters outside escapes and backtick code.

    Not a Markdown parser: runs other than two stars (or four between adjacent
    spans) and nested emphasis are not interpreted. Markers must flank
    non-whitespace content; backtick code inside bold is retained literally.
    Unclosed backticks protect the remainder conservatively.
    """
    remove = set()
    opening = None
    i = 0
    while i < len(text):
        if text[i] == '\\' and i + 1 < len(text):
            i += 2
        elif text[i] == '`':
            end = i + 1
            while end < len(text) and text[end] == '`':
                end += 1
            marker = text[i:end]
            close = text.find(marker, end)
            i = len(text) if close < 0 else close + len(marker)
        elif text[i] == '*':
            end = i + 1
            while end < len(text) and text[end] == '*':
                end += 1
            count = end - i
            if count == 2 or (count == 4 and opening is not None):
                for pos in range(i, end, 2):
                    can_open = pos + 2 < len(text) and not text[pos + 2].isspace()
                    can_close = pos > 0 and not text[pos - 1].isspace()
                    if opening is not None and can_close and pos > opening + 2:
                        remove.update((opening, opening + 1, pos, pos + 1))
                        opening = None
                    elif can_open:
                        opening = pos
            i = end
        else:
            i += 1
    return ''.join(c for pos, c in enumerate(text) if pos not in remove)


def load_lexicon(path=ROOT / 'resources' / 'pronunciation' / 'lexicon.json'):
    def unique(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                raise ValueError('duplicate JSON key')
            result[key] = value
        return result
    data = json.loads(path.read_text(encoding='utf-8'), object_pairs_hook=unique)
    if not isinstance(data, dict) or type(data.get('version')) is not int or data['version'] != 1 or not isinstance(data.get('entries'), dict):
        raise ValueError('invalid lexicon schema')
    overrides = {}
    for term, entry in data['entries'].items():
        if not isinstance(term, str) or not term.strip() or not isinstance(entry, dict):
            raise ValueError('invalid lexicon entry')
        phonemes = entry.get('phonemes')
        provenance = entry.get('provenance')
        if not isinstance(phonemes, str) or not phonemes.strip() or entry.get('status') not in ('candidate', 'accepted') or not provenance or not isinstance(provenance, (str, dict)):
            raise ValueError('invalid lexicon entry')
        overrides[term] = phonemes
    return overrides


def synthesize(engine, text, *, voice='im_nicola', language='it'):
    text = normalize_speech(text)
    if not text.strip():
        raise ValueError('empty speech')
    helper_path = Path(__file__).resolve().with_name('kokoro_pronunciation.py')
    spec = importlib.util.spec_from_file_location('kokoro_pronunciation', helper_path)
    helper = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(helper)
    overrides = load_lexicon() if language == 'it' else {}
    phonemes, _ = helper.prepare(text, lambda s: engine.tokenizer.phonemize(s, language), engine.tokenizer.vocab, overrides)
    helper.validate(phonemes, engine.tokenizer.vocab)
    if voice == 'im_nicola' and language == 'it':
        return helper.synthesize(engine, phonemes)
    return engine.create(phonemes, voice=voice, lang=language, speed=1.0, is_phonemes=True)


def encode_wav(audio, rate):
    if rate != RATE or getattr(audio, 'ndim', 1) != 1:
        raise ValueError('invalid audio shape or rate')
    frames = len(audio)
    if not 0 < frames <= MAX_FRAMES:
        raise ValueError('invalid audio length')
    pcm = array.array('h')
    if pcm.itemsize != 2:
        raise ValueError('unsupported PCM')
    nonzero = False
    for value in audio:
        sample = float(value)
        if not math.isfinite(sample) or abs(sample) >= 1:
            raise ValueError('invalid sample')
        n = int(sample * 32767)
        nonzero |= n != 0
        pcm.append(n)
    if len(pcm) != frames or not nonzero:
        raise ValueError('empty PCM')
    if sys.byteorder != 'little':
        pcm.byteswap()
    raw = pcm.tobytes()
    if len(raw) != frames * 2 or len(raw) > MAX_FRAMES * 2:
        raise ValueError('invalid PCM length')
    out = io.BytesIO()
    with wave.open(out, 'wb') as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(RATE)
        w.writeframes(raw)
    wav = out.getvalue()
    if len(wav) != 44 + frames * 2 or len(wav) > 44 + MAX_FRAMES * 2:
        raise ValueError('invalid WAV length')
    return wav, frames


def play(wav):
    import winsound
    # Synchronous is the default (flag 0). SND_SYNC is absent in Python 3.11.
    winsound.PlaySound(wav, winsound.SND_MEMORY | winsound.SND_NODEFAULT | winsound.SND_NOSTOP)


def emit(event):
    print(json.dumps(event, separators=(',', ':')), flush=True)


def run(stream, synth_only=False, runtime_fn=runtime, synth_fn=synthesize, player=play, emit_fn=emit,
        *, clock_fn=time.perf_counter, duration_sink=None):
    # Timing is injection-only; failures must not affect synthesis or playback.
    def sample():
        if synth_only or clock_fn is None or duration_sink is None:
            return None
        try:
            return clock_fn()
        except Exception:
            return None

    def play_timed(wav, started):
        ended = sample() if started is not None else None
        try:
            player(wav)
        finally:
            if ended is not None:
                try:
                    duration_ms = (ended - started) * 1000
                    if math.isfinite(duration_ms) and duration_ms >= 0:
                        duration_sink('synthesisToPlayerMs', duration_ms)
                except Exception:
                    pass

    try:
        request = read_request(stream)
        # Configured injections receive these keyword arguments; legacy calls receive none.
        configured = 'options' in request
        options = request.get('options', {})
        kwargs = {'voice': options.get('voice', 'im_nicola'), 'language': options.get('language', 'it')} if configured else {}
        def start_runtime():
            engine = runtime_fn(**kwargs)
            if configured and kwargs['voice'] not in engine.get_voices():
                raise ValueError('voice unavailable')
            return engine
        if 'segments' in request:
            if synth_only:
                raise ValueError('batch synthesize-only unsupported')
            texts = request['segments']
            if any(not normalize_speech(text).strip() for text in texts):
                raise ValueError('empty speech')
            emit_fn({'type': 'synthesizing'})
            with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
                engine = start_runtime()
            for index, text in enumerate(texts):
                with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
                    started = sample()
                    audio, rate = synth_fn(engine, text, **kwargs)
                    wav, _ = encode_wav(audio, rate)
                emit_fn({'type': 'speaking', 'index': index})
                play_timed(wav, started)
                emit_fn({'type': 'segment-done', 'index': index})
            emit_fn({'type': 'done'})
            return 0
        text = request['text']
        if not normalize_speech(text).strip():
            raise ValueError('empty speech')
        emit_fn({'type': 'synthesizing'})
        # Third-party Python diagnostics must never enter the metadata protocol.
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            engine = start_runtime()
            started = sample()
            audio, rate = synth_fn(engine, text, **kwargs)
            wav, frames = encode_wav(audio, rate)
        if synth_only:
            emit_fn({'type': 'validated', 'sampleRate': RATE, 'frames': frames})
        else:
            emit_fn({'type': 'speaking'})
            play_timed(wav, started)
            emit_fn({'type': 'done'})
        return 0
    except Exception:
        emit_fn({'type': 'error'})
        return 1


def main(argv=None):
    args = sys.argv[1:] if argv is None else argv
    if args == ['--help']:
        print('Usage: kokoro-speak.py [--synthesize-only]\nReads one JSON object with a text string from stdin.')
        return 0
    if args not in ([], ['--synthesize-only']):
        emit({'type': 'error'})
        return 1
    return run(sys.stdin.buffer, bool(args))


if __name__ == '__main__':
    sys.exit(main())
