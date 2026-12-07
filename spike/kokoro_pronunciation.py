"""Bounded local phoneme spike; importing this module requires only the stdlib."""
import re

# Unicode word boundaries, but ASCII-only case folding for the English spellings.
# Scoped flags retain Unicode boundary checks and avoid matching İ, ı or ſ.
OVERRIDES = {'file': 'fˈaɪl', 'json': 'dʒˈeɪsən', '\\': 'bˈækslæʃ', 'roadmap': 'ɹˈoʊdmæp', 'bug': 'bˈʌɡ'}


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
