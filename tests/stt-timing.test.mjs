import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { loadSttBackend } from '../spike/stt-backend.mjs';
import { runTrial } from '../spike/stt-mic.mjs';

// Stand in for the two large model files and the native runtime only in the
// reference module. Keep its orchestration, validation, warmup and disposal real.
const reference = new URL('../spike/stt-reference.mjs', import.meta.url).href;
const root = path.resolve('simulated-voice-runtime');
const library = path.join(root, 'node_modules/@transcribe-cpp/win32-x64-cpu-vulkan');
const entry = pathToFileURL(path.join(root, 'node_modules/transcribe-cpp/dist/index.js')).href;
const pins = new Map([
  ['whisper-medium-Q8_0.gguf', [831538144, '09e6a65e7de377aa5b10bae24608bc6f8ca2ed04b3993ef10d4a02bcd9a82adf']],
  ['silero-vad-v6.2-F32.gguf', [1241056, '0d871a800c420fdd5d1b17a3aea4296d1c39608f0ff4a9295eb76457eb1c88e6']],
]);
let now, failure, disposed, imports;
export const realpathSync = file => file;
export const statSync = file => ({ size: pins.get(path.basename(file))[0] });
export async function* createReadStream(file) { now += 12; yield path.basename(file); }
export function createHash() {
  let file;
  return { update(chunk) { file = chunk; }, digest: () => failure === 'hash' ? 'invalid' : pins.get(file)[1] };
}
export const artifactDir = () => library;
export const libraryPath = () => path.join(library, 'transcribe.dll');
export const TranscribeModel = {
  async load(file) {
    const role = path.basename(file).startsWith('whisper') ? 'asr' : 'vad';
    now += role === 'asr' ? 45 : 65;
    if (failure === role) throw Error('load failed');
    return {
      backend: 'cpu', device: { deviceType: 'cpu' }, roles: [role],
      capabilities: { nativeSampleRate: 16000, languages: ['en'] },
      vadInfo: { sampleRate: 16000, frameSamples: 512 },
      createVadSession: () => ({
        run() { now += 8; return { firstFrame: 0, probs: [0], segments: [] }; },
        dispose() { disposed.push('session'); },
      }),
      dispose() { disposed.push(role); },
    };
  },
};

test('reference timings isolate verification, loading and full preparation without touching native code', async t => {
  const env = ['PI_VOICE_STT_RUNTIME', 'PI_VOICE_STT_MODELS', 'PI_VOICE_STT_ADAPTER', 'TRANSCRIBE_LIBRARY', 'TRANSCRIBE_CUDA_RUNTIME_DIR'];
  const saved = new Map(env.map(key => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  process.env.PI_VOICE_STT_RUNTIME = process.env.PI_VOICE_STT_MODELS = root;
  delete process.env.PI_VOICE_STT_ADAPTER;
  const hook = registerHooks({ resolve(specifier, context, next) {
    if (context.parentURL === reference && ['node:fs', 'node:crypto', entry].includes(specifier)) {
      if (specifier === entry) imports++;
      return { shortCircuit: true, url: import.meta.url };
    }
    return next(specifier, context);
  } });
  t.after(() => hook.deregister());
  const verify = { stage: 'model-verify', durationMs: 24 };
  const load = { stage: 'model-load', durationMs: 110 };
  const prepare = { stage: 'capture-prepare', durationMs: 142 };
  for (const scenario of ['hash', 'vad', 'ok']) {
    now = 100; failure = scenario; disposed = []; imports = 0;
    const samples = [];
    const timing = { timingNow: () => now, onTiming: sample => samples.push(sample) };
    const trial = runTrial({ ...timing, warm: () => loadSttBackend({ ...timing, optionsJson: '{"language":"en"}' }),
      confirm: async () => { now += 1000; return false; }, open: () => assert.fail('no recorder') });
    if (scenario === 'ok') assert.equal(await trial, 'cancelled');
    else await assert.rejects(trial, scenario === 'hash' ? /model hash mismatch/ : /load failed/);
    assert.deepEqual(samples, scenario === 'hash' ? [] : scenario === 'vad' ? [verify] : [verify, load, prepare]);
    assert.deepEqual(disposed, scenario === 'hash' ? [] : scenario === 'vad' ? ['asr'] : ['session', 'vad', 'asr']);
    if (scenario === 'hash') assert.equal(imports, 0);
  }
});
