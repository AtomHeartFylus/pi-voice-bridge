import ast
import importlib.util
import pathlib
import unittest

SOURCE = pathlib.Path(__file__).resolve().parents[1] / 'spike/kokoro_pronunciation.py'
spec = importlib.util.spec_from_file_location('spike', SOURCE)
spike = importlib.util.module_from_spec(spec)
spec.loader.exec_module(spike)
TEXT = r'Il percorso C:\progetti contiene un file JSON.'
VOCAB = set('abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_ ,.!?\'"\\:\nàèéˈɪʒɪəsæʃɹʊ')


def native(text):
    return text.strip()


class PreparationTests(unittest.TestCase):
    def test_original_partition_and_overrides(self):
        text = TEXT
        result, parts = spike.prepare(text, native, VOCAB)
        self.assertEqual(text, r'Il percorso C:\progetti contiene un file JSON.')
        self.assertEqual(''.join(p['raw'] for p in parts), text)
        self.assertEqual([(p['start'], p['end']) for p in parts], [(0, 14), (14, 15), (15, 36), (36, 40), (40, 41), (41, 45), (45, 46)])
        self.assertEqual([p['phonemes'] for p in parts if p['kind'] == 'override'], [' bˈækslæʃ ', 'fˈaɪl', 'dʒˈeɪsən'])
        self.assertEqual(result, 'Il percorso C: bˈækslæʃ progetti contiene un fˈaɪl dʒˈeɪsən.')
        for p in parts:
            self.assertEqual(text[p['start']:p['end']], p['raw'])

    def test_backslash_is_a_symbol_with_spoken_word_boundaries(self):
        text = r'C:\progetti'
        result, parts = spike.prepare(text, native, VOCAB)
        self.assertEqual(result, 'C: bˈækslæʃ progetti')
        self.assertEqual([p['raw'] for p in parts], ['C:', '\\', 'progetti'])
        self.assertEqual([p['kind'] for p in parts], ['native', 'override', 'native'])
        self.assertEqual([(p['start'], p['end']) for p in parts], [(0, 2), (2, 3), (3, 11)])
        self.assertEqual(''.join(p['raw'] for p in parts), text)

    def test_repeated_backslashes_preserve_both_source_symbols(self):
        text = r'\\'
        result, parts = spike.prepare(text, native, VOCAB)
        self.assertEqual([p['raw'] for p in parts], ['\\', '\\'])
        self.assertEqual([p['kind'] for p in parts], ['override', 'override'])
        self.assertEqual(result.split(), ['bˈækslæʃ', 'bˈækslæʃ'])
        self.assertEqual(''.join(p['raw'] for p in parts), text)

    def test_literal_controbarra_and_forward_slash_are_not_replaced(self):
        for text in ('controbarra', '/', r'C:/progetti'):
            with self.subTest(text=text):
                calls = []
                def fake(value):
                    calls.append(value)
                    return 'native!'
                result, parts = spike.prepare(text, fake, VOCAB)
                self.assertEqual(calls, [text])
                self.assertEqual(result, 'native!')
                self.assertEqual([p['kind'] for p in parts], ['native'])
                self.assertEqual(parts[0]['raw'], text)

    def test_boundaries_and_case(self):
        text = 'profile files file_id 2file file2 éfile fileé "FILE",\nJSON!'
        result, parts = spike.prepare(text, native, VOCAB)
        self.assertEqual([p['raw'] for p in parts if p['kind'] == 'override'], ['FILE', 'JSON'])
        self.assertEqual(''.join(p['raw'] for p in parts), text)
        self.assertIn('"fˈaɪl",', result)
        self.assertTrue(result.endswith('dʒˈeɪsən!'))

    def test_roadmap_literal_case_punctuation_and_boundaries(self):
        for text in ('Roadmap', 'roadmap', 'ROADMAP', '(Roadmap),'):
            with self.subTest(text=text):
                result, parts = spike.prepare(text, native, VOCAB | set('()'))
                self.assertEqual([p['phonemes'] for p in parts if p['kind'] == 'override'], ['ɹˈoʊdmæp'])
                self.assertEqual(''.join(p['raw'] for p in parts), text)
                for part in parts:
                    self.assertEqual(text[part['start']:part['end']], part['raw'])
        for text in ('éRoadmap', 'Roadmapé', '2Roadmap', 'Roadmap2', '_Roadmap', 'Roadmap_', 'preroadmap', 'roadmapping'):
            with self.subTest(text=text):
                calls = []
                result, parts = spike.prepare(text, lambda value: calls.append(value) or 'native', VOCAB)
                self.assertEqual((calls, result, parts[0]['kind']), ([text], 'native', 'native'))

    def test_bug_case_and_word_boundaries(self):
        vocab = VOCAB | set('ʌɡ')
        for text in ('bug', 'BUG', 'Bug', '(bug),'):
            with self.subTest(text=text):
                _, parts = spike.prepare(text, native, vocab | set('()'))
                self.assertEqual([p['phonemes'] for p in parts if p['kind'] == 'override'], ['bˈʌɡ'])
        for text in ('ébug', 'bugé', '2bug', 'bug2', '_bug', 'bug_', 'debug', 'bugging'):
            with self.subTest(text=text):
                calls = []
                _, parts = spike.prepare(text, lambda s: calls.append(s) or 'native', vocab)
                self.assertEqual((calls, parts[0]['kind']), ([text], 'native'))

    def test_unicode_lookalikes_are_not_english_overrides(self):
        for text in ('FİLE', 'fıle', 'JſON'):
            with self.subTest(text=text):
                calls = []
                def fake(value):
                    calls.append(value)
                    return 'native!'
                result, parts = spike.prepare(text, fake, VOCAB)
                self.assertEqual(calls, [text])
                self.assertEqual(result, 'native!')
                self.assertEqual([p['raw'] for p in parts], [text])
                self.assertEqual([p['kind'] for p in parts], ['native'])

    def test_no_match_uses_one_unmodified_native_call(self):
        calls = []
        text = ' profile files!\n'
        def fake(value):
            calls.append(value)
            return 'native!'
        result, parts = spike.prepare(text, fake, VOCAB)
        self.assertEqual((calls, result, parts[0]['raw']), ([text], 'native!', text))

    def test_dynamic_words_longest_prefix_and_nonrecursive_phonemes(self):
        text = 'API API-v2 API-v2x'
        result, parts = spike.prepare(text, native, VOCAB | {'-'}, {'api': 'API-v2', 'api-v2': 'long'})
        self.assertEqual(result, 'API-v2 long API-v2-v2x')
        self.assertEqual([p['raw'] for p in parts if p['kind'] == 'override'], ['API', 'API-v2', 'API'])
        self.assertEqual(''.join(p['raw'] for p in parts), text)
        self.assertEqual(''.join(p['phonemes'] for p in parts), result)
        for part in parts:
            self.assertEqual(text[part['start']:part['end']], part['raw'])

    def test_symbols_and_literal_regex_metacharacters(self):
        text = 'a/b+c x.y xay'
        result, parts = spike.prepare(text, native, VOCAB, {'/': 'slash', '+': 'plus', 'x.y': 'dot'})
        self.assertEqual(result, 'a slash b plus c dot xay')
        self.assertEqual([p['raw'] for p in parts if p['kind'] == 'override'], ['/', '+', 'x.y'])

    def test_unicode_keys_ascii_folding_and_unicode_boundaries(self):
        text = 'ÉAPI éapi Éapi_ xÉapi ÉAPIx !ÉaPi! İapi'
        result, parts = spike.prepare(text, lambda _: 'native', VOCAB, {'Éapi': 'hit'})
        self.assertEqual([p['raw'] for p in parts if p['kind'] == 'override'], ['ÉAPI', 'ÉaPi'])
        self.assertEqual(''.join(p['raw'] for p in parts), text)
        self.assertEqual(''.join(p['phonemes'] for p in parts), result)

    def test_unicode_case_variants_are_distinct_keys(self):
        result, parts = spike.prepare('ÉAPI éAPI', native, VOCAB, {'Éapi': 'upper', 'éapi': 'lower'})
        self.assertEqual(result, 'upper lower')
        self.assertEqual([p['raw'] for p in parts if p['kind'] == 'override'], ['ÉAPI', 'éAPI'])

    def test_endpoint_boundaries_for_mixed_keys(self):
        text = 'x#apix #APIx #API xapi# api#x API#!'
        _, parts = spike.prepare(text, lambda _: 'native', VOCAB, {'#api': 'one', 'api#': 'two'})
        self.assertEqual([p['raw'] for p in parts if p['kind'] == 'override'], ['#API', 'api#', 'API#'])

    def test_empty_mapping_and_invalid_keys(self):
        calls = []
        text = ' file \\ API '
        result, parts = spike.prepare(text, lambda s: calls.append(s) or 'native', VOCAB, {})
        self.assertEqual((calls, result, parts[0]['raw']), ([text], 'native', text))
        for overrides in ({'': 'x'}, {' \t': 'x'}, {'API': 'x', 'api': 'y'}, {'ÉA': 'x', 'Éa': 'y'}):
            with self.subTest(overrides=overrides), self.assertRaises(ValueError):
                spike.prepare('unmatched', native, VOCAB, overrides)

    def test_explicit_default_equivalence(self):
        for text in (TEXT, 'FILE json', r'x\\y', 'nothing'):
            with self.subTest(text=text):
                self.assertEqual(spike.prepare(text, native, VOCAB),
                                 spike.prepare(text, native, VOCAB, dict(spike.OVERRIDES)))

    def test_valid_phonemes_use_native_api_and_selected_voice(self):
        class K:
            class tokenizer:
                vocab = VOCAB
            def __init__(self):
                self.calls = []
            def create(self, *args, **kwargs):
                self.calls.append((args, kwargs))
                return ('samples', 24000)
        k = K()
        self.assertEqual(spike.synthesize(k, 'fˈaɪl'), ('samples', 24000))
        self.assertEqual(k.calls, [(('fˈaɪl',), {
            'voice': 'im_nicola', 'lang': 'it', 'speed': 1.0, 'is_phonemes': True
        })])

    def test_invalid_before_synthesis(self):
        class K:
            class tokenizer:
                vocab = VOCAB
            calls = 0
            def create(self, *args, **kwargs):
                self.calls += 1
        k = K()
        for value in ('', ' ', 'invalid☃'):
            with self.assertRaises(ValueError):
                spike.synthesize(k, value)
        self.assertEqual(k.calls, 0)
        for overrides in ({'file': '', 'json': 'ok'}, {'file': '☃', 'json': 'ok'}):
            with self.assertRaises(ValueError):
                spike.prepare('file', native, VOCAB, overrides)
        with self.assertRaises(ValueError):
            spike.prepare('none', lambda _: '☃', VOCAB)


class ShippedModuleScopeTests(unittest.TestCase):
    def test_module_is_a_pure_library_without_private_evidence_cli(self):
        source = SOURCE.read_text(encoding='utf-8')
        tree = ast.parse(source)
        top_level = {node.name for node in tree.body if isinstance(node, ast.FunctionDef)}
        self.assertEqual(top_level, {'validate', '_ascii_lower', 'compile_overrides', 'prepare', 'synthesize'})
        self.assertFalse(hasattr(spike, 'main'))
        self.assertFalse(hasattr(spike, 'TEXT'))
        imports = [alias.name for node in tree.body if isinstance(node, ast.Import) for alias in node.names]
        imports += [node.module for node in tree.body if isinstance(node, ast.ImportFrom)]
        self.assertEqual(imports, ['re'])
        names = {node.id for node in ast.walk(tree) if isinstance(node, ast.Name)}
        self.assertNotIn('__name__', names)
        literals = [node.value for node in ast.walk(tree) if isinstance(node, ast.Constant) and isinstance(node.value, str)]
        for private in ('docs/evidence', '.local-test', '.cache/kokoro', 'smoke-report', 'tecnico-'):
            self.assertFalse([value for value in literals if private in value], private)

    def test_public_behavior_surface_is_retained(self):
        for name in ('prepare', 'validate', 'compile_overrides', 'synthesize', 'OVERRIDES'):
            self.assertTrue(hasattr(spike, name), name)
        self.assertEqual(spike.OVERRIDES['json'], 'dʒˈeɪsən')


if __name__ == '__main__':
    unittest.main()
