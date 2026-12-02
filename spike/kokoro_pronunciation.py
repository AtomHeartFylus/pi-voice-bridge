"""Bounded local phoneme spike; importing this module requires only the stdlib."""
import re

# Unicode word boundaries, but ASCII-only case folding for the English spellings.
# Scoped flags retain Unicode boundary checks and avoid matching İ, ı or ſ.
OVERRIDES = {'file': 'fˈaɪl', 'json': 'dʒˈeɪsən', '\\': 'bˈækslæʃ', 'roadmap': 'ɹˈoʊdmæp', 'bug': 'bˈʌɡ'}
TEXT = r'Il percorso C:\progetti contiene un file JSON.'


def validate(phonemes, vocab):
    if not phonemes or not phonemes.strip():
        raise ValueError('empty phonemes')
    unknown = sorted(set(phonemes) - set(vocab))
    if unknown:
        raise ValueError('unsupported phoneme characters: ' + repr(unknown))
    return phonemes


def _ascii_lower(text):
    return text.translate(str.maketrans('ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz'))


def compile_overrides(overrides):
    """Compile literal keys with Unicode boundaries and ASCII-only case folding."""
    normalized = {}
    for key, value in overrides.items():
        if not isinstance(key, str) or not key.strip():
            raise ValueError('override keys must be non-empty strings with non-whitespace characters')
        folded = _ascii_lower(key)
        if folded in normalized:
            raise ValueError('duplicate override key under ASCII case folding: ' + repr(key))
        normalized[folded] = value
    if not normalized:
        return None, normalized
    alternatives = []
    for key in sorted(normalized, key=len, reverse=True):
        left = r'(?<!\w)' if re.match(r'\w', key[0]) else ''
        right = r'(?!\w)' if re.match(r'\w', key[-1]) else ''
        alternatives.append(left + '(?ai:' + re.escape(key) + ')' + right)
    return re.compile('|'.join(alternatives)), normalized


def prepare(text, phonemize, vocab, overrides=OVERRIDES):
    """Return phonemes and exact source partition with Python code-point offsets.

    Native G2P strips boundary whitespace. Restore one space at each whitespace
    boundary around an override, not the raw whitespace itself. Keys without
    word characters become spoken words with spaces on both sides.
    No-match calls native G2P once on the original text, as native create does.
    """
    pattern, normalized = compile_overrides(overrides)
    matches = list(pattern.finditer(text)) if pattern else []
    parts = []
    def segment(start, end):
        if start == end:
            return
        raw = text[start:end]
        spoken = phonemize(raw)
        if raw[0].isspace() and spoken and not spoken[0].isspace():
            spoken = ' ' + spoken
        if raw[-1].isspace() and spoken and not spoken[-1].isspace():
            spoken += ' '
        if not spoken and raw.isspace():
            spoken = ' '
        parts.append({'start': start, 'end': end, 'raw': raw, 'kind': 'native', 'phonemes': spoken})
    if not matches:
        result = phonemize(text)
        validate(result, vocab)
        return result, [{'start': 0, 'end': len(text), 'raw': text, 'kind': 'native', 'phonemes': result}]
    cursor = 0
    for match in matches:
        segment(cursor, match.start())
        value = validate(normalized[_ascii_lower(match.group())], vocab)
        if not re.search(r'\w', match.group()):
            value = ' ' + value + ' '
        parts.append({'start': match.start(), 'end': match.end(), 'raw': match.group(), 'kind': 'override', 'phonemes': value})
        cursor = match.end()
    segment(cursor, len(text))
    result = ''.join(p['phonemes'] for p in parts)
    return validate(result, vocab), parts


def synthesize(kokoro, phonemes):
    validate(phonemes, kokoro.tokenizer.vocab)
    return kokoro.create(phonemes, voice='im_nicola', lang='it', speed=1.0, is_phonemes=True)


def main():
    import ctypes
    import ctypes.util
    import hashlib
    import importlib.metadata
    import json
    import os
    import pathlib
    import sys
    import time
    import wave
    import numpy as np
    import onnxruntime as ort
    import espeakng_loader
    from kokoro_onnx import Kokoro
    from kokoro_onnx.config import EspeakConfig

    root = pathlib.Path(__file__).resolve().parent.parent
    cache = root / '.cache/kokoro'
    out = root / '.local-test/kokoro-backslash/tecnico-backslash.wav'
    evidence = root / 'docs/evidence/kokoro-backslash'
    if out.exists() or evidence.exists():
        raise FileExistsError('output or evidence already exists')
    baseline = list(json.loads((root / 'docs/evidence/kokoro-nicola-setup/smoke-report.json').read_text(encoding='utf-8'))['outputs'])
    baseline.append({'path': '.local-test/kokoro-pronunciation/tecnico-fonetico.wav',
                     'sha256': '6b079877d05bbea21589cfdd178d9d143ad6364a67be854e7c81754eeef5270b'})
    def hashes():
        checks = []
        for item in baseline:
            path = root / item['path']
            actual = hashlib.sha256(path.read_bytes()).hexdigest()
            checks.append({'path': item['path'], 'expected': item['sha256'], 'actual': actual, 'match': actual == item['sha256']})
        if len(checks) != 4 or not all(x['match'] for x in checks):
            raise RuntimeError('baseline WAV hash mismatch: ' + repr(checks))
        return checks
    before = hashes()
    os.environ.pop('PHONEMIZER_ESPEAK_LIBRARY', None)
    lib = pathlib.Path(espeakng_loader.get_library_path()).resolve()
    data = pathlib.Path(espeakng_loader.get_data_path()).resolve()
    if not lib.is_relative_to(cache.resolve()) or not data.is_relative_to(cache.resolve()) or not lib.is_file() or not data.is_dir():
        raise RuntimeError('bundled eSpeak paths invalid')
    ctypes.CDLL(str(lib))
    def fail_fallback(*args, **kwargs):
        raise RuntimeError('global eSpeak fallback forbidden')
    ctypes.util.find_library = fail_fallback
    session = ort.InferenceSession(str(cache / 'models/kokoro-v1.0.onnx'), providers=['CPUExecutionProvider'])
    if session.get_providers() != ['CPUExecutionProvider']:
        raise RuntimeError('unexpected provider')
    k = Kokoro.from_session(session, str(cache / 'models/voices-v1.0.bin'), espeak_config=EspeakConfig(lib_path=str(lib), data_path=str(data)))
    phonemes, parts = prepare(TEXT, lambda s: k.tokenizer.phonemize(s, 'it'), k.tokenizer.vocab)
    start = time.perf_counter()
    audio, rate = synthesize(k, phonemes)
    elapsed = time.perf_counter() - start
    a = np.asarray(audio)
    if rate != 24000 or a.ndim != 1 or not a.size or not np.isfinite(a).all() or not np.any(a):
        raise RuntimeError('invalid waveform')
    peak = float(np.max(np.abs(a)))
    if not 0 < peak < 1:
        raise RuntimeError('invalid peak')
    pcm = (a * 32767).astype('<i2')
    if not np.any(pcm) or pcm.nbytes + 100000 > 10_000_000:
        raise RuntimeError('invalid PCM or file budget')
    out.parent.mkdir(parents=True, exist_ok=False)
    with out.open('xb') as f:
        with wave.open(f, 'wb') as w:
            w.setnchannels(1); w.setsampwidth(2); w.setframerate(rate); w.writeframes(pcm.tobytes())
    with wave.open(str(out), 'rb') as w:
        if (w.getnchannels(), w.getsampwidth(), w.getframerate(), w.getnframes()) != (1, 2, rate, a.size) or len(w.readframes(a.size)) != pcm.nbytes:
            raise RuntimeError('WAV header/data mismatch')
    if out.stat().st_size != 44 + pcm.nbytes:
        raise RuntimeError('WAV size mismatch')
    after = hashes()
    report = {'raw_text': TEXT, 'offset_units': 'Python Unicode code points, end exclusive', 'parts': parts, 'full_phonemes': phonemes,
              'overrides': {'\\': {'phonemes': OVERRIDES['\\'], 'provenance': 'native en-us backslash observation; literal source separator, not the word controbarra'}, 'file': {'phonemes': OVERRIDES['file'], 'provenance': 'native en-us file observation'}, 'JSON': {'phonemes': OVERRIDES['json'], 'provenance': 'native en-us Jason observation; accepted by user in the preceding technical sample;  native en-us JSON dʒˈeɪsˈɑːn and Italian JSON dʒsˈon'}},
              'case_and_boundaries': 'Unicode word boundaries with ASCII-only case folding of file/JSON; underscores and digits count as word characters; literal backslashes have spoken word spacing',
              'limitations': ['Segment-based G2P loses cross-boundary context and may alter prosody; boundary whitespace is normalized.', 'Native tokenizer phonemize itself filters characters outside its vocabulary before returning them.', 'Perceived pronunciation and audio quality not assessed; no playback.'],
              'voice': 'im_nicola', 'lang': 'it', 'speed': 1.0, 'is_phonemes': True, 'providers': session.get_providers(), 'espeak_library': str(lib), 'espeak_data': str(data),
              'versions': {n: importlib.metadata.version(n) for n in ['kokoro-onnx', 'numpy', 'onnxruntime', 'phonemizer', 'espeakng-loader']}, 'python': sys.version,
              'tests_command': sys.argv[1] if len(sys.argv) > 1 else 'not supplied', 'tests_exit_code': int(sys.argv[2]) if len(sys.argv) > 2 else None,
              'baseline_before': before, 'baseline_after': after, 'output': {'path': str(out.relative_to(root)), 'sha256': hashlib.sha256(out.read_bytes()).hexdigest(), 'bytes': out.stat().st_size, 'sample_rate': rate, 'channels': 1, 'sample_width_bytes': 2, 'frames': int(a.size), 'duration_seconds': a.size / rate, 'synthesis_seconds': elapsed, 'float_peak': peak}}
    evidence.mkdir(parents=True, exist_ok=False)
    (evidence / 'report.json').write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    (evidence / 'report.md').write_text('# Pronunciation spike\n\nRaw text: `' + TEXT + '`\n\nFull phonemes: `' + phonemes + '`\n\nSee report.json for source offsets, provenance, settings, checks and measurements. File/JSON retain the phonemes accepted in the preceding sample. Backslash is a new candidate, not yet heard. Segment G2P can change context/prosody; native G2P filters its output. No listening or quality assessment of this new sample was performed.\n', encoding='utf-8')
    print(json.dumps(report, ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
