import { createHash } from 'node:crypto';
import { createReadStream, realpathSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { validateModel, vadGate } from './stt-core.mjs';
export { validateModel, vadGate } from './stt-core.mjs';

async function verifyFile(filename, size, expected) {
  if (statSync(filename).size !== size) throw new Error(`size mismatch: ${filename}`);
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filename)) hash.update(chunk);
  const actual = hash.digest('hex');
  console.log('sha256', JSON.stringify({ filename, expected, actual, match: actual === expected }));
  if (actual !== expected) throw new Error(`hash mismatch: ${filename}`);
}

async function main() {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const modelDir = path.join(root, '.cache/stt/models');
  const whisper = path.join(modelDir, 'whisper-medium-Q8_0.gguf');
  const silero = path.join(modelDir, 'silero-vad-v6.2-F32.gguf');
  const wav = path.join(root, '.local-test/kokoro/normale.wav');
  await verifyFile(whisper, 831538144, '09e6a65e7de377aa5b10bae24608bc6f8ca2ed04b3993ef10d4a02bcd9a82adf');
  await verifyFile(silero, 1241056, '0d871a800c420fdd5d1b17a3aea4296d1c39608f0ff4a9295eb76457eb1c88e6');
  const wavHash = createHash('sha256');
  for await (const chunk of createReadStream(wav)) wavHash.update(chunk);
  const wavActual = wavHash.digest('hex');
  console.log('wav_sha256', wavActual);
  if (wavActual !== '7751a552549d2c79f0ad22f70703198fe339c8ef605852183321a86679e9d65a') throw new Error('WAV hash mismatch');
  const ff = spawnSync('C:/ffmpeg/bin/ffmpeg.exe', ['-v', 'error', '-nostdin', '-i', wav, '-f', 'f32le', '-ac', '1', '-ar', '16000', 'pipe:1'], { maxBuffer: 8 * 1024 * 1024, timeout: 60000 });
  console.log('ffmpeg_exit', ff.status);
  if (ff.error || ff.status !== 0 || !ff.stdout.length || ff.stdout.length % 4 !== 0) throw new Error(`ffmpeg failed: ${ff.error ?? ff.stderr.toString()}`);
  // Copy from Buffer to a stable aligned Float32Array; Windows x64 is little endian.
  const samples = new Float32Array(ff.stdout.length / 4);
  for (let i = 0; i < samples.length; i++) samples[i] = ff.stdout.readFloatLE(i * 4);
  console.log('wav_pcm_samples', samples.length);
  delete process.env.TRANSCRIBE_LIBRARY;
  delete process.env.TRANSCRIBE_CUDA_RUNTIME_DIR;
  const transcribe = await import('transcribe-cpp');
  const expectedDir = realpathSync(path.join(root, 'node_modules/@transcribe-cpp/win32-x64-cpu-vulkan')).toLowerCase();
  if (realpathSync(transcribe.artifactDir()).toLowerCase() !== expectedDir ||
      realpathSync(transcribe.libraryPath()).toLowerCase() !== realpathSync(path.join(expectedDir, 'transcribe.dll')).toLowerCase()) throw new Error('unexpected library');
  let asrModel, vadModel, vad;
  try {
    asrModel = await transcribe.TranscribeModel.load(whisper, { backend: 'cpu' });
    vadModel = await transcribe.TranscribeModel.load(silero, { backend: 'cpu' });
    for (const [name, model] of [['asr', asrModel], ['vad', vadModel]]) {
      console.log('model', name, JSON.stringify(validateModel(name, model)));
    }
    vad = vadModel.createVadSession();
    let calls = 0;
    const runVad = pcm => vad.run(pcm);
    const runAsr = pcm => { calls++; return asrModel.transcribe(pcm, { language: 'it', task: 'transcribe' }); };
    const zero = await vadGate(new Float32Array(32000), runVad, runAsr);
    console.log('silence', JSON.stringify({ speech: zero.speech, segments: zero.segments, asrCalls: calls }));
    if (zero.speech || calls !== 0) throw new Error('silence must skip ASR');
    const positive = await vadGate(samples, runVad, runAsr);
    console.log('positive_segments', JSON.stringify(positive.segments));
    if (!positive.speech || calls !== 1) throw new Error('synthetic clip must contain VAD speech');
    console.log('expected_text', JSON.stringify('Buongiorno, questa è una prova della voce italiana.'));
    console.log('observed_text', JSON.stringify(positive.asr.text));
    console.log('observed_raw_text', JSON.stringify(positive.asr.rawText));
    console.log('exact_text_match', positive.asr.text === 'Buongiorno, questa è una prova della voce italiana.');
  } finally {
    if (vad) { vad.dispose(); console.log('dispose_vad_session'); }
    if (vadModel) { vadModel.dispose(); console.log('dispose_vad_model'); }
    if (asrModel) { asrModel.dispose(); console.log('dispose_asr_model'); }
    await new Promise(resolve => setImmediate(resolve));
    console.log('cleanup_turn_complete');
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main().catch(error => { console.error(error); process.exitCode = 1; });
}
