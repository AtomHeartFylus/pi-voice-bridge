import { pathToFileURL } from 'node:url';
import { parseBackendEnv, validateBackend } from './backend-config.mjs';

export async function loadSttBackend({ adapter = process.env.PI_VOICE_STT_ADAPTER, optionsJson = process.env.PI_VOICE_STT_OPTIONS, onTiming, timingNow } = {}) {
  const options = optionsJson === undefined ? {} : parseBackendEnv('sttOptions', optionsJson);
  if (adapter !== undefined) validateBackend('sttAdapter', adapter);
  const module = adapter === undefined ? await import('./stt-reference.mjs') : await import(pathToFileURL(adapter).href);
  if (typeof module.createSttBackend !== 'function') throw new Error('invalid STT factory');
  // Instrumentation is local to the reference implementation, never part of adapter options.
  const backend = await module.createSttBackend(adapter === undefined ? { options, onTiming, timingNow } : { options });
  if (!backend || typeof backend.transcribe !== 'function' || typeof backend.dispose !== 'function') {
    if (typeof backend?.dispose === 'function') await backend.dispose();
    throw new Error('invalid STT backend');
  }
  return backend;
}

// Validate the entire result at the trust boundary before forwarding it to IPC.
export function validateSttResult(result) {
  if (!result || typeof result !== 'object' || Array.isArray(result) || Object.getPrototypeOf(result) !== Object.prototype) throw new Error('invalid STT result');
  const keys = Object.keys(result);
  if (result.kind === 'no-speech' && keys.length === 1) return result;
  if (result.kind === 'transcript' && keys.length === 3 && keys.includes('text') && keys.includes('complete') && result.complete === true && typeof result.text === 'string' && result.text.trim() && result.text.length <= 4096 && !/[\u0000-\u001f\u007f-\u009f]/u.test(result.text) && !/[\uD800-\uDFFF]/u.test(result.text)) return result;
  throw new Error('invalid STT result');
}
