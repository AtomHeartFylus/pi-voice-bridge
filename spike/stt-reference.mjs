import { createHash } from 'node:crypto';
import { createReadStream, realpathSync, statSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { startSttTiming, validateModel, vadGate } from './stt-core.mjs';
import { runtimeConfig } from './runtime-config.mjs';

async function verifyFile(filename, size, expected) {
  if (statSync(filename).size !== size) throw new Error('model size mismatch');
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filename)) hash.update(chunk);
  if (hash.digest('hex') !== expected) throw new Error('model hash mismatch');
}
export async function createSttBackend({ options, onTiming, timingNow }) {
  if (Object.keys(options).some(key => key !== 'language') || (options.language !== undefined && (typeof options.language !== 'string' || !options.language.trim()))) throw new Error('invalid reference options');
  const language = options.language ?? 'it';
  const dir = runtimeConfig().models;
  const whisper = path.join(dir, 'whisper-medium-Q8_0.gguf');
  const silero = path.join(dir, 'silero-vad-v6.2-F32.gguf');
  const verified = startSttTiming('model-verify', onTiming, timingNow);
  await verifyFile(whisper, 831538144, '09e6a65e7de377aa5b10bae24608bc6f8ca2ed04b3993ef10d4a02bcd9a82adf');
  await verifyFile(silero, 1241056, '0d871a800c420fdd5d1b17a3aea4296d1c39608f0ff4a9295eb76457eb1c88e6');
  verified?.();
  const loaded = startSttTiming('model-load', onTiming, timingNow);
  delete process.env.TRANSCRIBE_LIBRARY;
  delete process.env.TRANSCRIBE_CUDA_RUNTIME_DIR;
  const t = await import(pathToFileURL(path.join(runtimeConfig().runtime, 'node_modules/transcribe-cpp/dist/index.js')).href);
  const expected = realpathSync(path.join(runtimeConfig().runtime, 'node_modules/@transcribe-cpp/win32-x64-cpu-vulkan')).toLowerCase();
  if (realpathSync(t.artifactDir()).toLowerCase() !== expected || realpathSync(t.libraryPath()).toLowerCase() !== realpathSync(path.join(expected, 'transcribe.dll')).toLowerCase()) throw new Error('unexpected library');
  let asr, vadModel, session;
  const dispose = async () => { if (session) session.dispose(); if (vadModel) vadModel.dispose(); if (asr) asr.dispose(); await new Promise(resolve => setImmediate(resolve)); };
  try {
    asr = await t.TranscribeModel.load(whisper, { backend: 'cpu' });
    vadModel = await t.TranscribeModel.load(silero, { backend: 'cpu' });
    validateModel('asr', asr, language); validateModel('vad', vadModel);
    session = vadModel.createVadSession();
    loaded?.();
    const runVad = pcm => session.run(pcm);
    const runAsr = pcm => asr.transcribe(pcm, { language, task: 'transcribe' });
    const silence = new Float32Array(32000);
    const v = await vadGate(silence, runVad, runAsr);
    if (v.speech) throw new Error('warmup silence detected speech');
    return { async transcribe(pcm, { sampleRate, signal }) {
      if (sampleRate !== 16000 || signal?.aborted) throw new Error('invalid transcription request');
      const result = await vadGate(pcm, runVad, runAsr);
      if (signal?.aborted) throw new Error('trial interrupted');
      return result.speech ? { kind: 'transcript', text: result.asr.text, complete: true } : { kind: 'no-speech' };
    }, dispose };
  } catch (error) { await dispose(); throw error; }
}
