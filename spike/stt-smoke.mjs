import { createHash } from 'node:crypto';
import { createReadStream, realpathSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

import { validateModel, vadGate } from './stt-core.mjs';
import { runtimeConfig } from './runtime-config.mjs';
export { validateModel, vadGate } from './stt-core.mjs';

// Reference backend contract; keep in sync with stt-reference.mjs (tests compare them).
export const REFERENCE_MODELS = Object.freeze({
  whisper: Object.freeze({ file: 'whisper-medium-Q8_0.gguf', size: 831538144, sha256: '09e6a65e7de377aa5b10bae24608bc6f8ca2ed04b3993ef10d4a02bcd9a82adf' }),
  silero: Object.freeze({ file: 'silero-vad-v6.2-F32.gguf', size: 1241056, sha256: '0d871a800c420fdd5d1b17a3aea4296d1c39608f0ff4a9295eb76457eb1c88e6' }),
});
export const REFERENCE_PACKAGE = '@transcribe-cpp/win32-x64-cpu-vulkan';
export const DEFAULT_LANGUAGE = 'it';
export const FFMPEG_TIMEOUT_MS = 60000;
export const FFMPEG_MAX_OUTPUT_BYTES = 8 * 1024 * 1024; // ~131 s of 16 kHz float32 mono; larger input fails
const MAX_EXPECT_CHARS = 4096;

export const USAGE = `Usage: node spike/stt-smoke.mjs --audio <absolute-file> --expect <transcript> --ffmpeg <absolute-ffmpeg> [--language <code>]
       node spike/stt-smoke.mjs --help

Loads the reference STT models (real inference) and fails unless the transcript equals --expect exactly.

  --audio     Absolute path of a user-supplied audio file (any format ffmpeg can decode).
  --expect    Exact expected transcript (non-empty). Comparison is strict; any difference exits 1.
  --ffmpeg    Absolute path of an existing ffmpeg executable. It is run without a shell, with a 60 s timeout
              and an 8 MiB output cap, to produce 16 kHz mono float32 PCM.
  --language  ASR language code (default: ${DEFAULT_LANGUAGE}, the reference adapter default).
  --help, -h  Print this text and exit 0 without touching files, models or processes.

Environment (absolute paths, as for the extension): PI_VOICE_STT_RUNTIME (directory containing node_modules with
transcribe-cpp; default: this checkout) and PI_VOICE_STT_MODELS (directory with the reference .gguf models;
default: <checkout>/.cache/stt/models). Exit codes: 0 pass, 1 runtime/mismatch failure, 2 usage error.
`;

export class UsageError extends Error {}

const FLAGS = new Set(['audio', 'expect', 'ffmpeg', 'language']);
export function parseArgs(argv) {
  if (!Array.isArray(argv)) throw new UsageError('invalid arguments');
  if (argv.includes('--help') || argv.includes('-h')) return { help: true };
  const values = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    const match = /^--([a-z]+)(?:=([\s\S]*))?$/.exec(typeof token === 'string' ? token : '');
    if (!match || !FLAGS.has(match[1])) throw new UsageError(`unknown or unexpected argument: ${JSON.stringify(token)}`);
    const name = match[1];
    let value = match[2];
    if (value === undefined) {
      value = argv[++i];
      if (typeof value !== 'string' || value.startsWith('--')) throw new UsageError(`--${name} requires a value`);
    }
    if (Object.hasOwn(values, name)) throw new UsageError(`--${name} given more than once`);
    values[name] = value;
  }
  for (const name of ['audio', 'expect', 'ffmpeg']) if (values[name] === undefined) throw new UsageError(`--${name} is required`);
  for (const name of ['audio', 'ffmpeg']) {
    if (!path.isAbsolute(values[name]) || /[\x00-\x1f\x7f]/.test(values[name])) throw new UsageError(`--${name} must be an absolute path without control characters`);
  }
  if (!values.expect.trim() || values.expect.length > MAX_EXPECT_CHARS || /[\x00-\x08\x0b-\x1f\x7f]/.test(values.expect)) {
    throw new UsageError(`--expect must be non-empty text of at most ${MAX_EXPECT_CHARS} characters without control characters`);
  }
  const language = values.language ?? DEFAULT_LANGUAGE;
  if (!/^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(language)) throw new UsageError('--language must be a short language code such as it or en');
  return { help: false, audio: values.audio, expect: values.expect, ffmpeg: values.ffmpeg, language };
}

export async function verifyFile(filename, size, expected, log = console.log) {
  if (statSync(filename).size !== size) throw new Error(`size mismatch: ${filename}`);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filename)) hash.update(chunk);
  const actual = hash.digest('hex');
  log('sha256', JSON.stringify({ filename, expected, actual, match: actual === expected }));
  if (actual !== expected) throw new Error(`hash mismatch: ${filename}`);
}

function requireFile(filename, label) {
  let stat;
  try { stat = statSync(filename); } catch (error) { throw new Error(`${label} is not accessible: ${filename} (${error.message})`, { cause: error }); }
  if (!stat.isFile()) throw new Error(`${label} is not a file: ${filename}`);
}

export function convertAudio({ ffmpeg, audio }, spawn = spawnSync, log = console.log) {
  const result = spawn(ffmpeg, ['-v', 'error', '-nostdin', '-i', audio, '-f', 'f32le', '-ac', '1', '-ar', '16000', 'pipe:1'],
    { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: FFMPEG_MAX_OUTPUT_BYTES, timeout: FFMPEG_TIMEOUT_MS });
  log('ffmpeg_exit', result.status);
  const stdout = result.stdout;
  if (result.error || result.signal || result.status !== 0 || !stdout?.length || stdout.length % 4 !== 0) {
    const reason = result.error?.code === 'ENOBUFS' ? `output exceeds ${FFMPEG_MAX_OUTPUT_BYTES} bytes` : (result.error ?? result.signal ?? result.stderr?.toString().slice(0, 2000) ?? 'invalid output');
    throw new Error(`ffmpeg failed: ${reason}`);
  }
  // Copy from Buffer to a stable aligned Float32Array; Windows x64 is little endian.
  const samples = new Float32Array(stdout.length / 4);
  for (let i = 0; i < samples.length; i++) {
    samples[i] = stdout.readFloatLE(i * 4);
    if (!Number.isFinite(samples[i])) throw new Error('ffmpeg produced non-finite PCM');
  }
  log('audio_pcm_samples', samples.length);
  return samples;
}

async function loadTranscribe(runtime) {
  delete process.env.TRANSCRIBE_LIBRARY;
  delete process.env.TRANSCRIBE_CUDA_RUNTIME_DIR;
  return import(pathToFileURL(path.join(runtime, 'node_modules/transcribe-cpp/dist/index.js')).href);
}

function checkLibrary(transcribe, runtime) {
  const expectedDir = realpathSync(path.join(runtime, 'node_modules', REFERENCE_PACKAGE)).toLowerCase();
  if (realpathSync(transcribe.artifactDir()).toLowerCase() !== expectedDir ||
      realpathSync(transcribe.libraryPath()).toLowerCase() !== realpathSync(path.join(expectedDir, 'transcribe.dll')).toLowerCase()) throw new Error('unexpected library');
}

// Effects (hashing, ffmpeg, native import) occur only here, after arguments and paths are validated.
export async function runSmoke(options, deps = {}) {
  const { env = process.env, log = console.log, spawn = spawnSync, verify = verifyFile, load = loadTranscribe, checkLib = checkLibrary } = deps;
  const { runtime, models } = runtimeConfig(env);
  const whisper = path.join(models, REFERENCE_MODELS.whisper.file);
  const silero = path.join(models, REFERENCE_MODELS.silero.file);
  requireFile(options.audio, 'audio');
  requireFile(options.ffmpeg, 'ffmpeg');
  const samples = convertAudio(options, spawn, log);
  await verify(whisper, REFERENCE_MODELS.whisper.size, REFERENCE_MODELS.whisper.sha256, log);
  await verify(silero, REFERENCE_MODELS.silero.size, REFERENCE_MODELS.silero.sha256, log);
  const transcribe = await load(runtime);
  checkLib(transcribe, runtime);
  let asrModel, vadModel, vad;
  try {
    asrModel = await transcribe.TranscribeModel.load(whisper, { backend: 'cpu' });
    vadModel = await transcribe.TranscribeModel.load(silero, { backend: 'cpu' });
    log('model', 'asr', JSON.stringify(validateModel('asr', asrModel, options.language)));
    log('model', 'vad', JSON.stringify(validateModel('vad', vadModel)));
    vad = vadModel.createVadSession();
    let calls = 0;
    const runVad = pcm => vad.run(pcm);
    const runAsr = pcm => { calls++; return asrModel.transcribe(pcm, { language: options.language, task: 'transcribe' }); };
    const zero = await vadGate(new Float32Array(32000), runVad, runAsr);
    log('silence', JSON.stringify({ speech: zero.speech, segments: zero.segments, asrCalls: calls }));
    if (zero.speech || calls !== 0) throw new Error('silence must skip ASR');
    const positive = await vadGate(samples, runVad, runAsr);
    log('positive_segments', JSON.stringify(positive.segments));
    if (!positive.speech || calls !== 1) throw new Error('audio must contain VAD speech');
    const match = positive.asr.text === options.expect;
    log('expected_text', JSON.stringify(options.expect));
    log('observed_text', JSON.stringify(positive.asr.text));
    log('observed_raw_text', JSON.stringify(positive.asr.rawText));
    log('exact_text_match', match);
    if (!match) throw new Error('transcript mismatch: observed text differs from --expect');
    return { match, text: positive.asr.text };
  } finally {
    if (vad) { vad.dispose(); log('dispose_vad_session'); }
    if (vadModel) { vadModel.dispose(); log('dispose_vad_model'); }
    if (asrModel) { asrModel.dispose(); log('dispose_asr_model'); }
    await new Promise(resolve => setImmediate(resolve));
    log('cleanup_turn_complete');
  }
}

// Returns the process exit code; help and usage errors perform no file, model, native or process operation.
export async function main(argv = process.argv.slice(2), deps = {}) {
  const { out = text => process.stdout.write(text), err = text => process.stderr.write(text) } = deps;
  let options;
  try { options = parseArgs(argv); } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    err(`stt-smoke: ${error.message}\n\n${USAGE}`);
    return 2;
  }
  if (options.help) { out(USAGE); return 0; }
  try { await runSmoke(options, deps); return 0; } catch (error) {
    err(`stt-smoke: ${error instanceof Error ? error.stack ?? error.message : error}\n`);
    return 1;
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main().then(code => { process.exitCode = code; }, error => { console.error(error); process.exitCode = 1; });
}
