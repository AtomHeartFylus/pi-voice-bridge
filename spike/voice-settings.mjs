import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { BACKEND_ENV, validateBackend, parseBackendEnv, validateBackendEffective } from './backend-config.mjs';

// Effective permissions. Reading finals also needs active TTS and raw --voice-reader on in this Pi process;
// Windows control additionally needs raw --voice-control on. Saved permission alone selects neither process.
export const VOICE_DEFAULTS = Object.freeze({ sttEnabled: true, autoSend: false, maxSeconds: 60, remoteControlEnabled: false, ttsEnabled: true, finalReaderEnabled: false, busySteering: false });
// Version-1 persona-scoped keys: still stored and type-validated, but INERT. They are never effective and are
// never copied or translated into the generic keys above, so an old saved `true` cannot widen consent.
export const LEGACY_INERT_KEYS = Object.freeze(['readerEnabled', 'orchestratorEnabled']);
const PATHS = Object.freeze({ sttRuntime: 'PI_VOICE_STT_RUNTIME', sttModels: 'PI_VOICE_STT_MODELS', kokoroDir: 'PI_VOICE_KOKORO_DIR', python: 'PI_VOICE_PYTHON', controlHost: 'PI_VOICE_CONTROL_HOST' });
const MAX_BYTES = 64 * 1024;
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
function validate(values, allowNull = false) {
  if (!values || typeof values !== 'object' || Array.isArray(values) || ![Object.prototype, null].includes(Object.getPrototypeOf(values))) throw new Error('settings must be an object');
  for (const [key, value] of Object.entries(values)) {
    if (!own(VOICE_DEFAULTS, key) && !LEGACY_INERT_KEYS.includes(key) && !own(PATHS, key) && !own(BACKEND_ENV, key)) throw new Error(`unknown setting: ${key}`);
    if (allowNull && value === null) continue;
    if (own(BACKEND_ENV, key)) { validateBackend(key, value);
    } else if (own(PATHS, key)) {
      if (typeof value !== 'string' || !value.trim() || !path.isAbsolute(value)) throw new Error(`invalid path: ${key}`);
    } else if (key === 'maxSeconds') {
      if (!Number.isSafeInteger(value) || value < 1 || value > 300) throw new Error('invalid maxSeconds');
    } else if (typeof value !== 'boolean') throw new Error(`invalid boolean: ${key}`);
  }
  return values;
}
export function createVoiceSettingsStore({ file }) {
  if (typeof file !== 'string' || !file) throw new Error('file is required');
  function read() {
    let fd;
    try { fd = fs.openSync(file, 'r'); } catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
    try {
      const buffer = Buffer.alloc(MAX_BYTES + 1);
      let length = 0, n;
      while (length < buffer.length && (n = fs.readSync(fd, buffer, length, buffer.length - length, null)) > 0) length += n;
      if (length > MAX_BYTES) throw new Error('settings file too large');
      let doc;
      try { doc = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, length))); }
      catch {
        // Parser messages/cause can contain excerpts of private settings input.
        throw Object.assign(new Error('Invalid settings JSON or UTF-8; preserve and correct the original file.'), { code: 'VOICE_SETTINGS_FORMAT' });
      }
      if (!doc || typeof doc !== 'object' || Array.isArray(doc) || Object.keys(doc).length !== 2 || doc.version !== 1 || !own(doc, 'values')) throw Object.assign(new Error('Invalid or unsupported settings document; preserve the original file.'), { code: 'VOICE_SETTINGS_SCHEMA' });
      try { return { ...validate(doc.values) }; }
      catch { throw Object.assign(new Error('Invalid settings values; review the supported schema and preserve the original file.'), { code: 'VOICE_SETTINGS_SCHEMA' }); }
    } finally { fs.closeSync(fd); }
  }
  function update(patch, { expected, validateEffective } = {}) {
    validate(patch, true);
    if (expected !== undefined) validate(expected);
    if (validateEffective !== undefined && typeof validateEffective !== 'function') throw new Error('invalid effective settings validator');
    const lock = file + '.lock';
    const lockFd = fs.openSync(lock, 'wx');
    let temp, ownsTemp = false;
    try {
      const values = read();
      if (expected !== undefined) {
        for (const key of Object.keys(patch)) if (!isDeepStrictEqual(values[key], expected[key])) throw new Error('Settings changed since preview; retry configuration.');
      }
      for (const [key, value] of Object.entries(patch)) { if (value === null) delete values[key]; else values[key] = value; }
      validateEffective?.({ ...values });
      const data = JSON.stringify({ version: 1, values }, null, 2) + '\n';
      if (Buffer.byteLength(data) > MAX_BYTES) throw new Error('settings file too large');
      temp = `${file}.${randomUUID()}.tmp`;
      const tempFd = fs.openSync(temp, 'wx');
      ownsTemp = true;
      try { fs.writeFileSync(tempFd, data, 'utf8'); } finally { fs.closeSync(tempFd); }
      fs.renameSync(temp, file);
      return values;
    } finally {
      try { if (ownsTemp) { try { fs.unlinkSync(temp); } catch (e) { if (e.code !== 'ENOENT') throw e; } } }
      finally { try { fs.closeSync(lockFd); } finally { fs.unlinkSync(lock); } }
    }
  }
  return { file, read, update };
}
export function resolveVoiceSettings({ stored = {}, legacy = {}, env = process.env } = {}) {
  validate(stored); validate(legacy);
  const envPaths = {};
  for (const [key, name] of Object.entries(PATHS)) if (env[name] !== undefined) envPaths[key] = env[name];
  for (const [key, name] of Object.entries(BACKEND_ENV)) if (env[name] !== undefined && !own(stored, key) && !own(legacy, key)) envPaths[key] = parseBackendEnv(key, env[name]);
  // Lower-priority environment values must not invalidate an explicit valid UI override.
  const effective = { ...VOICE_DEFAULTS, ...envPaths, ...legacy, ...stored };
  for (const key of LEGACY_INERT_KEYS) delete effective[key];
  validate(effective);
  validateBackendEffective(effective);
  return effective;
}
export function buildVoiceRuntimeEnv(settings, baseEnv = process.env) {
  validate(settings);
  validateBackendEffective(settings);
  const result = { ...baseEnv };
  for (const [key, name] of Object.entries(PATHS)) if (own(settings, key)) result[name] = settings[key];
  for (const [key, name] of Object.entries(BACKEND_ENV)) if (own(settings, key)) result[name] = ['sttAdapter', 'ttsCommand'].includes(key) ? settings[key] : JSON.stringify(settings[key]);
  // Dormant TTS drafts are not active child/runtime configuration. They must pass
  // command/argv relationship checks when TTS is explicitly enabled again.
  if (settings.ttsEnabled === false) for (const key of ['ttsCommand', 'ttsArgs', 'ttsOptions']) delete result[BACKEND_ENV[key]];
  return result;
}
