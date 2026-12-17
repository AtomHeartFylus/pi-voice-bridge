import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

FIXTURE = Path(__file__).resolve().with_name('fixtures') / 'speech-composition.mjs'


def node_on_path():
    name = 'node.exe' if os.name == 'nt' else 'node'
    for entry in os.get_exec_path():
        directory = Path(entry)
        candidate = directory / name
        if directory.is_absolute() and candidate.is_file() and os.access(candidate, os.X_OK):
            return candidate
    raise AssertionError('Speech composition requires Node on an absolute PATH entry')


class SpeechCompositionTests(unittest.TestCase):
    def run_scenario(self, scenario):
        self.assertTrue(Path(sys.executable).is_absolute())
        with tempfile.TemporaryDirectory(prefix='voice-speech-composition-') as scratch:
            env = {key: os.environ[key] for key in ('SYSTEMROOT', 'WINDIR') if key in os.environ}
            env.update(TEMP=scratch, TMP=scratch)
            result = subprocess.run(
                [str(node_on_path()), str(FIXTURE), sys.executable, scenario],
                cwd=scratch, env=env, capture_output=True, encoding='utf-8', timeout=25,
            )
        self.assertEqual(result.returncode, 0, f'{scenario}\n{result.stdout}{result.stderr}')

    def test_ordered_segments_and_close(self):
        self.run_scenario('ordered-success')

    def test_playback_failure_acknowledges_only_completed_prefix(self):
        # A premature acknowledgement may be invisible if playback succeeds.
        # Fail each position independently, including the first and last.
        for position in ('first', 'second', 'third'):
            with self.subTest(position=position):
                self.run_scenario(f'{position}-playback-failure')
