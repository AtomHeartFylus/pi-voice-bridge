import path from 'node:path';
export const BACKEND_ENV = Object.freeze({ sttAdapter:'PI_VOICE_STT_ADAPTER', ttsCommand:'PI_VOICE_TTS_COMMAND', ttsArgs:'PI_VOICE_TTS_ARGS', sttOptions:'PI_VOICE_STT_OPTIONS', ttsOptions:'PI_VOICE_TTS_OPTIONS' });
export function validateBackend(key, value) {
  if (key === 'sttAdapter' || key === 'ttsCommand') {
    if (typeof value !== 'string' || !value.trim() || !path.isAbsolute(value) || /[\x00-\x1f\x7f]/.test(value)) throw Error(`invalid path: ${key}`);
  } else if (key === 'ttsArgs') {
    if (!Array.isArray(value) || value.length > 32 || Object.keys(value).length !== value.length || value.some(v => typeof v !== 'string' || v.length > 2048 || /[\x00-\x1f\x7f]/.test(v))) throw Error('invalid ttsArgs');
  } else {
    const seen = new Set();
    function visit(v, depth) {
      if (depth > 5) throw Error(`invalid ${key}: depth`);
      if (v === null || typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) return;
      if (!v || typeof v !== 'object' || seen.has(v)) throw Error(`invalid ${key}`);
      if (!Array.isArray(v) && ![Object.prototype, null].includes(Object.getPrototypeOf(v))) throw Error(`invalid ${key}`);
      seen.add(v);
      if (Array.isArray(v) && (Object.keys(v).length !== v.length || Object.keys(v).some((k, i) => k !== String(i)))) throw Error(`invalid ${key}`);
      for (const k of Reflect.ownKeys(v)) {
        if (typeof k !== 'string' || ['__proto__','prototype','constructor'].includes(k)) throw Error(`invalid ${key}: key`);
        const d = Object.getOwnPropertyDescriptor(v,k);
        if (!d || !('value' in d)) throw Error(`invalid ${key}`);
        if (Array.isArray(v) && k === 'length') continue;
        if (!d.enumerable) throw Error(`invalid ${key}`);
        visit(d.value, depth + 1);
      }
      seen.delete(v);
    }
    if (!value || typeof value !== 'object' || Array.isArray(value) || ![Object.prototype,null].includes(Object.getPrototypeOf(value))) throw Error(`invalid ${key}`);
    visit(value, 0);
    if (Buffer.byteLength(JSON.stringify(value), 'utf8') > 4096) throw Error(`invalid ${key}: too large`);
  }
  return value;
}
export function parseBackendEnv(key, value) {
  if (!['sttAdapter','ttsCommand'].includes(key)) { try { value = JSON.parse(value); } catch { throw Error(`invalid JSON: ${BACKEND_ENV[key]}`); } }
  return validateBackend(key, value);
}
export function validateBackendEffective(values) {
  if (values.ttsEnabled !== false && Object.hasOwn(values,'ttsArgs') && !values.ttsCommand) throw Error('ttsArgs requires ttsCommand');
}
