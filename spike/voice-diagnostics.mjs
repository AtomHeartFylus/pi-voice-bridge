// Static checks only: never import native/custom modules, spawn, infer or use audio.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { runtimeConfig, runtimeRequire } from './runtime-config.mjs';
import { BACKEND_ENV } from './backend-config.mjs';
import { resolveVoiceSettings } from './voice-settings.mjs';

export const REFERENCE_MODEL_PINS = Object.freeze({
  stt: Object.freeze([
    Object.freeze(['whisper-medium-Q8_0.gguf', 831538144, '09e6a65e7de377aa5b10bae24608bc6f8ca2ed04b3993ef10d4a02bcd9a82adf', 'https://huggingface.co/handy-computer/whisper-medium-gguf/resolve/ec78f06fded51aa82cde751678b78f76f78c8b7f/whisper-medium-Q8_0.gguf']),
    Object.freeze(['silero-vad-v6.2-F32.gguf', 1241056, '0d871a800c420fdd5d1b17a3aea4296d1c39608f0ff4a9295eb76457eb1c88e6', 'https://huggingface.co/handy-computer/silero-vad-v6.2-gguf/resolve/97bbd75179f535e4708bccdf61e9278b8b60dfc7/silero-vad-v6.2-F32.gguf']),
  ]),
  tts: Object.freeze([
    Object.freeze(['kokoro-v1.0.onnx', 325505369, 'beb0d1848dee9a49da392cc3df26958d46cfa35d321edf434f52949153f0df3a', 'https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.1/kokoro-v1.0.onnx']),
    Object.freeze(['voices-v1.0.bin', 28214398, 'bca610b8308e8d99f32e6fe4197e7ec01679264efed0cac9140fe9c29f1fbf7d', 'https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.1/voices-v1.0.bin']),
  ]),
});

// A hint, not a doctor run. Start at the loaded package, never at a
// configured location. Do not follow links, open files or hash models.
export function missingDefaultAssets(settings, defaults = runtimeConfig({}), filesystem = fs, systemRoot = process.env.SystemRoot) {
  // A drive letter alone does not distinguish a local volume from a mapped
  // share. Limit this optional check to the Windows system drive.
  const drive = path.win32.parse(defaults.runtime).root;
  if (!/^[a-z]:\\$/i.test(drive) || drive.toLowerCase() !== path.win32.parse(systemRoot ?? '').root.toLowerCase()) return false;
  const missing = file => {
    const relative = path.relative(defaults.runtime, file);
    if (path.isAbsolute(relative) || relative.startsWith('..')) return false;
    let current = defaults.runtime;
    try {
      for (const part of relative.split(path.sep)) {
        current = path.join(current, part);
        const info = filesystem.lstatSync(current);
        if (info.isSymbolicLink()) return false;
        if (current === file) return !info.isFile();
      }
    } catch (error) {
      return error.code === 'ENOENT' || error.code === 'ENOTDIR';
    }
    return false;
  };
  const missingModel = (kind, dir) => REFERENCE_MODEL_PINS[kind].some(([name]) => missing(path.join(dir, name)));
  if (settings.sttEnabled && !settings.sttAdapter && !settings.sttModels && missingModel('stt', defaults.models)) return true;
  if (settings.ttsEnabled && !settings.ttsCommand && !settings.kokoroDir) {
    return (!settings.python && missing(defaults.python)) || missingModel('tts', path.join(defaults.kokoro, 'models'));
  }
  return false;
}

const PATH_FIELDS = { runtime: 'sttRuntime', models: 'sttModels', kokoro: 'kokoroDir', python: 'python', controlHost: 'controlHost' };
const SAFE_REASONS = new Set(['not a file', 'file missing or unreadable', 'size mismatch', 'sha256 mismatch', 'model unreadable', 'static requirement unavailable']);
function validateSnapshot(config, sttEnabled, ttsEnabled) {
  const stored = { sttEnabled, ttsEnabled };
  for (const [key, setting] of Object.entries(PATH_FIELDS)) {
    const value = config[key];
    if (typeof value !== 'string' || /[\x00-\x1f\x7f]/.test(value)) throw Error('invalid path');
    stored[setting] = value;
  }
  for (const key of Object.keys(BACKEND_ENV)) if (Object.hasOwn(config, key)) stored[key] = config[key];
  // Reuse schema/relationship validation, including provided dormant values.
  // No preference file or ambient process environment is read.
  resolveVoiceSettings({ stored, env: {} });
}
export async function checkVoiceConfiguration(config, { sttEnabled = true, ttsEnabled = true, requireControlHost = false, signal } = {}, deps = {}) {
  const checks = [], notes = ['Static checks only: no inference, audio, custom protocol or Python import validation.'];
  const filesystem = deps.fs ?? fs, hashing = deps.hashing ?? crypto;
  const aborted = () => { if (signal?.aborted) throw Error('Setup aborted'); };
  const add = (code, status, label, detail, remediation) => checks.push({ code, status, label: String(label).slice(0, 1024), ...(detail ? { detail } : {}), ...(remediation ? { remediation } : {}) });
  const check = async (code, label, fn, remediation) => {
    aborted();
    try { await fn(); aborted(); add(code, 'ok', label); }
    catch (error) {
      aborted();
      add(code, 'missing/invalid', label, SAFE_REASONS.has(error.message) ? error.message : 'static requirement unavailable', remediation);
    }
  };
  const file = p => {
    let stat;
    try { stat = filesystem.statSync(p); } catch { throw Error('file missing or unreadable'); }
    if (!stat.isFile()) throw Error('not a file');
    return stat;
  };
  const models = async (kind, directory) => {
    for (const [index, [name, size, expected]] of REFERENCE_MODEL_PINS[kind].entries()) {
      const p = path.join(directory, name);
      await check(`${kind}.model.${index}`, p, async () => {
        if (file(p).size !== size) throw Error('size mismatch');
        const hash = hashing.createHash('sha256');
        let bytesRead = 0;
        // Inclusive end permits exactly one extra byte to detect post-stat
        // growth, not an unbounded stream. Re-stat before accepting the digest.
        try { for await (const chunk of filesystem.createReadStream(p, { end: size })) { aborted(); bytesRead += chunk.length; if (bytesRead > size) throw Error('size mismatch'); hash.update(chunk); } }
        catch (error) { aborted(); if (error.message === 'size mismatch') throw error; throw Error('model unreadable'); }
        if (file(p).size !== size) throw Error('size mismatch');
        if (hash.digest('hex') !== expected) throw Error('sha256 mismatch');
      }, 'Provision the pinned model and compare its expected size and SHA-256.');
    }
  };
  let validated = false;
  try {
    aborted();
    if (typeof requireControlHost !== 'boolean') throw Error('invalid control selector');
    validateSnapshot(config, sttEnabled, ttsEnabled); validated = true;
    if (sttEnabled) {
      for (const [index, name] of ['@handy-computer/recorder', 'koffi'].entries()) await check(`stt.capture.${index}`, name,
        () => (deps.runtimeRequire ?? runtimeRequire)({ PI_VOICE_STT_RUNTIME: config.runtime }).resolve(name),
        'Install pinned scripts/stt-runtime dependencies into PI_VOICE_STT_RUNTIME.');
      if (config.sttAdapter) await check('stt.adapter', config.sttAdapter, () => file(config.sttAdapter), 'Select an existing trusted compatible STT module.');
      else {
        for (const [index, p] of [path.join(config.runtime, 'node_modules/transcribe-cpp/dist/index.js'), path.join(config.runtime, 'node_modules/@transcribe-cpp/win32-x64-cpu-vulkan/transcribe.dll')].entries()) await check(`stt.reference.${index}`, p, () => file(p), 'Prepare the pinned reference STT runtime.');
        await models('stt', config.models);
      }
    } else add('stt', 'not-required', 'STT', 'Disabled for this check.');
    if (ttsEnabled) {
      if (config.ttsCommand) await check('tts.adapter', config.ttsCommand, () => file(config.ttsCommand), 'Select an existing trusted compatible TTS executable.');
      else { await check('tts.python', config.python, () => file(config.python), 'Prepare the reference Python runtime.'); await models('tts', path.join(config.kokoro, 'models')); }
    } else add('tts', 'not-required', 'TTS', 'Disabled for this check.');
    if (requireControlHost) await check('control.host', config.controlHost, () => file(config.controlHost), 'Build the optional control host on the target machine.');
    else add('control.host', 'not-checked', config.controlHost, 'Optional control host.');
    add('execution', 'not-checked', 'custom backend inference, contract, or audio', 'File presence and static checks do not prove protocol compatibility or inference.');
  } catch {
    add(signal?.aborted ? 'configuration.aborted' : 'configuration.schema', 'missing/invalid', 'Configuration', signal?.aborted ? 'Setup aborted' : validated ? 'Static check failed' : 'Invalid configuration schema or backend relationship.', 'Review the selected configuration; no backend was executed.');
  }
  const errors = checks.filter(item => item.status === 'missing/invalid').map(item => `${item.label}: ${item.detail}${item.remediation ? '; ' + item.remediation : ''}`);
  return { ok: errors.length === 0, checks, errors, notes };
}
