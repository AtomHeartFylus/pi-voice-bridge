"""Run the shipped Python emitter without constructing an engine or playing audio."""
import importlib.util
import io
from pathlib import Path
import sys
import wave


def main():
    script = Path(__file__).resolve().parents[2] / 'spike' / 'kokoro-speak.py'
    spec = importlib.util.spec_from_file_location('kokoro_speak', script)
    adapter = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(adapter)
    scenario, = sys.argv[1:]
    fail_at = {'ordered-success': None, 'first-playback-failure': 1,
               'second-playback-failure': 2, 'third-playback-failure': 3}[scenario]
    segments = ('Prima: café.', 'Second: 世界.', 'Third: 🙂.')
    engine = object()
    synthesized = played = 0

    def synthesize(actual_engine, text):
        nonlocal synthesized
        # Escape run's adapter-error handler if the fixture itself is wrong.
        if actual_engine is not engine or synthesized >= len(segments) or text != segments[synthesized]:
            raise SystemExit('fixture received unexpected engine or segment')
        synthesized += 1
        return [0.25] * synthesized, 24000

    def play(wav):
        nonlocal played
        played += 1
        with wave.open(io.BytesIO(wav), 'rb') as audio:
            if audio.getnframes() != played or synthesized != played:
                raise SystemExit('fixture received unexpected playback order')
        print(f'playback {played}', file=sys.stderr, flush=True)
        if played == fail_at:
            raise RuntimeError('intentional playback failure')

    return adapter.run(sys.stdin.buffer, runtime_fn=lambda: engine, synth_fn=synthesize, player=play)


if __name__ == '__main__':
    sys.exit(main())
