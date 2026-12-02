// Owned helper protocol: newline-delimited canonical JSON envelopes on stdout/stdin.
// Build the owned native helper explicitly with scripts/build-voice-control.mjs.
import { spawn as nodeSpawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { runtimeConfig } from './runtime-config.mjs';
import { performance } from 'node:perf_hooks';
import { CONTROL_CLIENT_MS, CONTROL_REQUEST_MS, CONTROL_MAX_BYTES, decodeControlRequest, encodeControlRequest, encodeControlResponse, decodeControlResponse } from './voice-control-contract.mjs';

const ownerKey = Symbol.for('pi-voice-bridge.voice-control.owner');
const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const suffixPattern = /^probe-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
function suffixArgs(suffix) {
  if (suffix === undefined) return [];
  if (typeof suffix !== 'string' || !suffixPattern.test(suffix)) throw new Error('Invalid control endpoint.');
  return [suffix];
}
function childOptions() {
  const env = {};
  for (const key of ['SystemRoot', 'WINDIR', 'TEMP', 'TMP']) if (process.env[key]) env[key] = process.env[key];
  if (env.SystemRoot) env.PATH = `${env.SystemRoot}\\System32`;
  return { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], env };
}
function start(mode, opts) {
  return (opts.spawn ?? nodeSpawn)(opts.executablePath ?? runtimeConfig().controlHost, [mode, ...suffixArgs(opts.endpointSuffix)], childOptions());
}
function fields(value, keys) {
  return value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k));
}
function safeError(onError) { try { onError?.(new Error('Voice control helper failed.')); } catch {} }

export async function createControlReceiver(options) {
  const { onCommand, onError } = options ?? {};
  if (typeof onCommand !== 'function') throw new Error('Invalid control handler.');
  suffixArgs(options.endpointSuffix);
  if (globalThis[ownerKey]) throw new Error('Voice control receiver already owned.');
  const slot = {};
  globalThis[ownerKey] = slot;
  let child;
  try { child = start('server', options); } catch { delete globalThis[ownerKey]; throw new Error('Voice control helper failed to start.'); }
  const pending = new Map();
  let ready = false, closing = false, failed = false, didClose = false, closeTask, buffered = Buffer.alloc(0);
  const closeTimeoutMs = options.closeTimeoutMs ?? 2500;
  let settleReady;
  const startup = new Promise((resolve, reject) => { settleReady = { resolve, reject }; });
  let finishClose;
  const closed = new Promise(resolve => { finishClose = resolve; });
  const abortAll = () => { for (const entry of pending.values()) { clearTimeout(entry.timer); entry.controller.abort(); } pending.clear(); };
  const fail = () => {
    if (failed) return;
    failed = true;
    abortAll();
    if (!ready) settleReady.reject(new Error('Voice control helper failed to start.'));
    else if (!closing) safeError(onError);
    try { child.kill(); } catch {}
  };
  const startupTimer = setTimeout(fail, 5000);
  child.on('error', fail);
  child.stdin.on('error', fail);
  child.stdout.on('error', fail);
  child.on('close', () => {
    didClose = true;
    clearTimeout(startupTimer);
    abortAll();
    if (globalThis[ownerKey] === slot) delete globalThis[ownerKey];
    if (!ready) settleReady.reject(new Error('Voice control helper failed to start.'));
    else if (!closing && !failed) safeError(onError);
    finishClose();
  });
  function send(reply) {
    if (!closing && !failed) { try { child.stdin.write(`${JSON.stringify(reply)}\n`); } catch { fail(); } }
  }
  function line(bytes) {
    let msg;
    try { msg = JSON.parse(bytes.toString('utf8')); } catch { return fail(); }
    if (!ready) {
      if (!fields(msg, ['kind']) || msg.kind !== 'ready') return fail();
      ready = true; clearTimeout(startupTimer); settleReady.resolve(); return;
    }
    if (fields(msg, ['kind', 'id']) && msg.kind === 'cancel' && idPattern.test(msg.id)) {
      const entry = pending.get(msg.id);
      if (entry) { pending.delete(msg.id); clearTimeout(entry.timer); entry.controller.abort(); }
      return;
    }
    if (!fields(msg, ['kind', 'id', 'frame']) || msg.kind !== 'request' || typeof msg.id !== 'string' || !idPattern.test(msg.id) || typeof msg.frame !== 'string' || pending.has(msg.id) || pending.size >= 8) return fail();
    let request;
    try {
      const frame = Buffer.from(msg.frame, 'base64');
      if (frame.toString('base64') !== msg.frame) throw new Error();
      request = decodeControlRequest(frame);
    } catch { return fail(); }
    const controller = new AbortController();
    const deadline = performance.now() + CONTROL_REQUEST_MS;
    const entry = { controller, timer: null };
    entry.timer = setTimeout(() => {
      if (pending.delete(msg.id)) {
        controller.abort();
        send({ kind: 'reply', id: msg.id, frame: encodeControlResponse(request.requestId, 'timeout').toString('base64') });
      }
    }, CONTROL_REQUEST_MS);
    pending.set(msg.id, entry);
    Promise.resolve().then(() => {
      if (controller.signal.aborted) return undefined;
      return onCommand(request.action, { signal: controller.signal, deadline });
    }).then(status => {
      if (pending.get(msg.id) !== entry) return;
      pending.delete(msg.id); clearTimeout(entry.timer);
      let frame;
      try { frame = encodeControlResponse(request.requestId, status); } catch { frame = encodeControlResponse(request.requestId, 'error'); }
      send({ kind: 'reply', id: msg.id, frame: frame.toString('base64') });
    }, () => {
      if (pending.get(msg.id) !== entry) return;
      pending.delete(msg.id); clearTimeout(entry.timer);
      send({ kind: 'reply', id: msg.id, frame: encodeControlResponse(request.requestId, 'error').toString('base64') });
      safeError(onError);
    });
  }
  child.stdout.on('data', chunk => {
    if (closing || failed) return;
    if (chunk.length > 8192 || buffered.length + chunk.length > 8192) return fail();
    buffered = Buffer.concat([buffered, chunk]);
    while (true) {
      const end = buffered.indexOf(10);
      if (end < 0) { if (buffered.length > 1024) fail(); return; }
      if (end > 1024) return fail();
      const value = buffered.subarray(0, end); buffered = buffered.subarray(end + 1);
      line(value);
      if (failed) return;
    }
  });
  await startup;
  return { close() {
    if (didClose) return Promise.resolve();
    if (closeTask) return closeTask;
    closing = true; abortAll();
    try { child.stdin.end(); } catch {}
    closeTask = new Promise((resolve, reject) => {
      const killTimer = setTimeout(() => { try { child.kill(); } catch {} }, Math.min(1000, closeTimeoutMs / 2));
      const deadline = setTimeout(() => { clearTimeout(killTimer); reject(Object.assign(new Error('Voice control close unconfirmed.'), { code: 'ETIMEDOUT' })); }, closeTimeoutMs);
      closed.then(() => { clearTimeout(killTimer); clearTimeout(deadline); resolve(); });
    });
    return closeTask;
  } };
}

export async function requestVoiceControl(action, options = {}) {
  const id = randomUUID();
  const request = encodeControlRequest(id, action);
  suffixArgs(options.endpointSuffix);
  const fault = code => Object.assign(new Error('Voice control request not confirmed.'), { code });
  let child;
  try { child = start('client', options); } catch { throw fault('ENOENT'); }
  return new Promise((resolve, reject) => {
    let output = Buffer.alloc(0), done = false;
    const stop = code => {
      if (done) return;
      done = true; clearTimeout(timer);
      try { child.kill(); } catch {}
      reject(fault(code));
    };
    const timer = setTimeout(() => stop('ETIMEDOUT'), options.clientTimeoutMs ?? CONTROL_CLIENT_MS);
    child.on('error', error => stop(['ENOENT', 'EACCES', 'ECONNREFUSED'].includes(error?.code) ? error.code : 'EPROTO'));
    child.stdin.on('error', () => stop('EPROTO'));
    child.stdout.on('error', () => stop('EPROTO'));
    child.stdout.on('data', chunk => {
      if (done) return;
      if (output.length + chunk.length > CONTROL_MAX_BYTES) { stop('EPROTO'); return; }
      output = Buffer.concat([output, chunk]);
    });
    child.on('close', (code, signal) => {
      if (done) return;
      done = true; clearTimeout(timer);
      if (code !== 0 || signal != null) { reject(fault(code === 3 ? 'ETIMEDOUT' : code === 2 ? 'ENOENT' : 'EPROTO')); return; }
      try { resolve(decodeControlResponse(output, id).status); } catch { reject(fault('EPROTO')); }
    });
    try { child.stdin.end(request); } catch { stop('EPROTO'); }
  });
}
