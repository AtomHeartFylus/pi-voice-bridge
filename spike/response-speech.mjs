import { spawn as nodeSpawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { runtimeConfig } from './runtime-config.mjs';
const script = fileURLToPath(new URL('./kokoro-speak.py', import.meta.url));
// A reload must not forget a still-running synthesizer/player. Never release on kill().
const slotKey = Symbol.for('pi-voice-bridge.speech-child');
export const speechBusy = () => !!globalThis[slotKey];
export const stopSpeech = () => globalThis[slotKey]?.stop() ?? Promise.resolve(true);
// Observe actual close, including an owner retained across an extension reload; never stop it here.
export const waitSpeechIdle = () => globalThis[slotKey]?.closed ?? Promise.resolve();

// Tab, LF and CR stay speakable; every other C0/C1 control does not.
const unspeakableControl = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/u;
// Whether text contains only characters the speech channel accepts. The reader and its collector decide on a WHOLE final
// with this before queueing; there is no length or blank rule here.
export const isSpeakableText = text => typeof text === 'string' && text.isWellFormed() && !unspeakableControl.test(text);
// The single source of truth for what one speech segment may contain.
export const SPEECH_SEGMENT_MAX_UNITS = 512;
export const isSpeakableSegment = text => isSpeakableText(text) && !!text.trim() && text.length <= SPEECH_SEGMENT_MAX_UNITS;

export function startSpeech(text, deps = {}) {
  if (typeof text !== 'string' || !text.trim() || text.length > 4096 || !text.isWellFormed() || unspeakableControl.test(text)) {
    throw new Error('Cannot read reply: invalid text or more than 4096 characters.');
  }
  return startRequest({ text }, deps);
}

export function startSpeechSegments(segments, deps = {}) {
  if (!Array.isArray(segments) || segments.length < 1 || segments.length > 16 || !segments.every(isSpeakableSegment)) throw new Error('Invalid speech segments.');
  return startRequest({ segments: [...segments] }, deps);
}

function startRequest(request, deps) {
  const sourceEnv = deps.env ?? process.env;
  const config = runtimeConfig(sourceEnv);
  const batch = !!request.segments;
  if (config.ttsOptions !== undefined) request = { ...request, options: config.ttsOptions };
  const payload = Buffer.from(JSON.stringify(request), 'utf8');
  if (payload.length > 32768) throw new Error('Reply is too large for speech.');
  if (speechBusy()) throw new Error('Speech channel is busy.');
  const setTimer = deps.setTimer ?? setTimeout;
  const clearTimer = deps.clearTimer ?? clearTimeout;
  const env = {};
  const systemRoot = sourceEnv.SystemRoot ?? sourceEnv.SYSTEMROOT;
  for (const key of ['SystemRoot', 'WINDIR', 'TEMP', 'TMP']) {
    const value = sourceEnv[key] ?? (key === 'SystemRoot' ? systemRoot : undefined);
    if (value) env[key] = value;
  }
  if (systemRoot) env.PATH = path.win32.join(systemRoot, 'System32');
  // The bridge owns protocol/cancellation; the selected adapter owns the engine.
  if (!config.ttsCommand && sourceEnv.PI_VOICE_KOKORO_DIR !== undefined) env.PI_VOICE_KOKORO_DIR = config.kokoro;
  const command = config.ttsCommand ?? config.python;
  const args = config.ttsCommand ? [...(config.ttsArgs ?? [])] : ['-I', '-B', '-X', 'utf8', script];
  const child = (deps.spawn ?? nodeSpawn)(command, args, {
    shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], env,
  });
  let phase = 'starting', buffer = '', received = 0, failure, ended = false, killed = false, completed = 0;
  let resolveClosed, resolveStop, stopTimer, stopPromise;
  const closed = new Promise(resolve => { resolveClosed = resolve; });
  const kill = () => {
    if (killed || ended) return;
    killed = true;
    try { child.kill(); } catch {} // Ownership still belongs to this child until close.
  };
  const fail = reason => { if (batch && failure === 'cancelled') failure = reason; else failure ??= reason; kill(); };
  const ticket = {
    closed,
    stop() {
      if (ended) return Promise.resolve(true);
      if (stopPromise) return stopPromise;
      failure ??= 'cancelled';
      stopPromise = new Promise(resolve => { resolveStop = resolve; });
      stopTimer = setTimer(() => { resolveStop?.(false); resolveStop = undefined; }, 2000);
      kill();
      return stopPromise;
    },
  };
  globalThis[slotKey] = ticket;
  const lifetime = setTimer(() => fail('timeout'), 480000);
  const onState = state => { try { deps.onState?.(state); } catch {} };
  child.on('error', () => fail('error'));
  child.stdin.on('error', () => fail('error'));
  child.stdout.on('error', () => fail('error'));
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', data => {
    if (ended || (failure && !(batch && failure === 'cancelled'))) return;
    received += data.length;
    if (received > 2048) { fail('protocol'); return; }
    buffer += data;
    let newline;
    while ((newline = buffer.indexOf('\n')) !== -1) {
      // Strip only the optional CR in a CRLF terminator, never payload whitespace.
      const end = newline > 0 && buffer[newline - 1] === '\r' ? newline - 1 : newline;
      const line = buffer.slice(0, end); buffer = buffer.slice(newline + 1);
      let message;
      try { message = JSON.parse(line); } catch { fail('protocol'); return; }
      if (batch) {
        // Exact wire grammar also rejects duplicate keys and extra metadata.
        if (line === '{"type":"error"}') { fail('error'); return; }
        if (phase === 'starting' && line === '{"type":"synthesizing"}') { phase = 'synthesizing'; onState(phase); }
        else if (phase === 'synthesizing' && line === `{"type":"speaking","index":${completed}}` && completed < request.segments.length) { phase = 'speaking'; onState(phase); }
        else if (phase === 'speaking' && line === `{"type":"segment-done","index":${completed}}`) {
          completed++; phase = 'synthesizing'; onState(phase);
          try { deps.onProgress?.(completed); } catch {}
        } else if (phase === 'synthesizing' && completed === request.segments.length && line === '{"type":"done"}') phase = 'done';
        else { fail('protocol'); return; }
        continue;
      }
      if (!message || typeof message !== 'object' || Array.isArray(message) || Object.keys(message).length !== 1) { fail('protocol'); return; }
      if (message.type === 'error') { fail('error'); return; }
      if (phase === 'starting' && message.type === 'synthesizing') { phase = 'synthesizing'; onState(phase); }
      else if (phase === 'synthesizing' && message.type === 'speaking') { phase = 'speaking'; onState(phase); }
      else if (phase === 'speaking' && message.type === 'done') phase = 'done';
      else { fail('protocol'); return; }
    }
  });
  child.once('close', (code, signal) => {
    ended = true;
    if (batch && failure === 'cancelled' && buffer) failure = 'protocol';
    clearTimer(lifetime); if (stopTimer) clearTimer(stopTimer);
    const ok = !failure && phase === 'done' && !buffer && code === 0 && signal === null;
    if (globalThis[slotKey] === ticket) delete globalThis[slotKey];
    resolveStop?.(true); resolveStop = undefined;
    resolveClosed(batch ? { ok, reason: ok ? 'completed' : failure ?? 'error', completedSegments: completed } : { ok, reason: ok ? 'completed' : failure ?? 'error' });
  });
  try { child.stdin.end(payload); } catch { fail('error'); }
  return ticket;
}
