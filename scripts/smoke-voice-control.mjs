// Real Windows transport + real voice adapter; fake Pi/recorder only. NO microphone/audio.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { encodeControlRequest } from '../spike/voice-control-contract.mjs';
import { fileURLToPath } from 'node:url';
import { createControlReceiver, requestVoiceControl } from '../spike/voice-control-ipc.mjs';
import { install } from '../voice-review.ts';

const endpointSuffix = `probe-${randomUUID()}`;
const events = {}, flags = {}, peers = new EventEmitter(), children = [], hostExits = [], hosts = [];
let session = 'probe-one', resolveReady, rejectReady, resolveSpawn, current;
let receiverReady = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
let spawned = new Promise(resolve => { resolveSpawn = resolve; });
peers.on('pi-persona:memory-owner:v1', query => query.respond({ version: 1, provider: 'pi-persona', ready: true, persona: 'orchestrator', sessionId: query.sessionId }));
const pi = {
  registerFlag: (name, spec) => { flags[name] = spec.default; },
  getFlag: name => name === 'voice-orchestrator' ? 'on' : flags[name],
  on: (name, handler) => { events[name] = handler; },
  events: { emit: (name, value) => peers.emit(name, value), on: (name, fn) => { peers.on(name, fn); return () => peers.off(name, fn); } },
  registerShortcut() {}, registerCommand() {},
  sendUserMessage() { assert.fail('smoke must not submit to a model'); },
};
const ctx = { mode: 'tui', hasUI: true, isIdle: () => true, hasPendingMessages: () => false,
  sessionManager: { getSessionId: () => session, getLeafId: () => 'probe-leaf' },
  ui: { getEditorText: () => '', setEditorText() { assert.fail('no real transcript'); }, notify() {}, setWidget() {}, setStatus() {}, onTerminalInput: () => () => {} } };
install(pi, {
  speech: { busy: () => false, stop: async () => true, start() { assert.fail('no audio'); } },
  spawn: () => {
    const child = new EventEmitter(); child.connected = true; child.sent = [];
    child.send = (message, done) => { child.sent.push(message); done?.(); };
    child.kill = () => { child.killed = true; child.emit('killed'); return true; };
    children.push(child); resolveSpawn(child); return child;
  },
  createControlReceiver: async options => {
    try { current = await createControlReceiver({ ...options, endpointSuffix, spawn: (...args) => { const child = spawn(...args); hosts.push(child); child.on('close', code => hostExits.push(code)); return child; } }); resolveReady(current); return current; }
    catch (error) { rejectReady(error); throw error; }
  },
});
const request = action => requestVoiceControl(action, { endpointSuffix });
try {
  await events.session_start({ reason: 'startup' }, ctx); await receiverReady;
  assert.equal(await request('status'), 'idle');
  // A distinct native process must fail its FIRST_PIPE_INSTANCE claim.
  const binary = fileURLToPath(new URL('../.cache/voice-control-native/voice-control-host.exe', import.meta.url));
  const duplicate = spawn(binary, ['server', endpointSuffix], { windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
  let duplicateOutput = '';
  duplicate.stdout.on('data', data => { duplicateOutput += data; if (duplicateOutput.length > 4096) duplicate.kill(); });
  duplicate.stderr.resume();
  const duplicateExit = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { duplicate.kill(); reject(new Error('Second native owner did not fail closed promptly.')); }, 5000);
    duplicate.once('error', error => { clearTimeout(timer); reject(error); });
    duplicate.once('close', code => { clearTimeout(timer); resolve(code); });
  });
  assert.notEqual(duplicateExit, 0);
  for (const line of duplicateOutput.trim().split('\n').filter(Boolean)) assert.notEqual(JSON.parse(line).kind, 'ready');

  // Malformed clients must not dispatch any voice action (all are random probes).
  const identity = spawnSync(path.join(process.env.SystemRoot, 'System32', 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true, shell: false, timeout: 3000 });
  assert.equal(identity.status, 0);
  const sid = identity.stdout.match(/S-\d-(?:\d+-)*\d+/)?.[0]; assert.ok(sid);
  const slash = String.fromCharCode(92);
  const pipePath = slash + slash + '.' + slash + 'pipe' + slash + 'pi-voice-control-' + createHash('sha256').update(sid).digest('hex') + '-' + endpointSuffix;
  const validFrame = encodeControlRequest(randomUUID(), 'toggle').toString();
  for (const bytes of [Buffer.alloc(513, 97), Buffer.from(validFrame.replace('"version":1', '"version":2')), Buffer.from(validFrame.replace('"version":1', '"version":1,"version":1'))]) {
    await new Promise((resolve, reject) => {
      const socket = net.createConnection(pipePath); let connected = false;
      socket.resume();
      const timer = setTimeout(() => { socket.destroy(); reject(new Error('Malformed client was not closed.')); }, 3000);
      socket.on('error', () => {});
      socket.on('connect', () => { connected = true; socket.write(bytes); });
      socket.once('close', () => { clearTimeout(timer); if (connected) resolve(); else reject(new Error('Malformed probe did not reach its own endpoint.')); });
    });
  }
  assert.equal(children.length, 0);

  // A real client disappearing during warmup must revoke the fake recorder.
  let departingClient;
  const lost = requestVoiceControl('toggle', { endpointSuffix, spawn: (...args) => { departingClient = spawn(...args); return departingClient; } });
  const cancelled = await spawned;
  const aborted = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Peer disconnect did not cancel startup.')), 3000);
    cancelled.once('killed', () => { clearTimeout(timer); resolve(); });
  });
  departingClient.kill(); await assert.rejects(lost); await aborted;
  cancelled.emit('message', { type: 'ready' }); assert.deepEqual(cancelled.sent, []);
  cancelled.emit('close', 1, null);
  spawned = new Promise(resolve => { resolveSpawn = resolve; });

  const opening = request('toggle'); const child = await spawned;
  child.emit('message', { type: 'ready' }); child.emit('message', { type: 'recording' });
  assert.equal(await opening, 'recording');
  assert.notEqual(child.killed, true, 'normal client completion must preserve recording');
  assert.equal(await request('status'), 'recording');
  assert.equal(await request('toggle'), 'finishing');
  assert.deepEqual(child.sent.filter(message => message.type === 'finish'), [{ type: 'finish' }]);
  child.emit('message', { type: 'processing', reason: 'manual' });
  child.emit('message', { type: 'no-speech' }); child.emit('close', 0, null);
  assert.equal(await request('status'), 'idle');
  await events.session_shutdown({ reason: 'new' }, ctx);
  session = 'probe-two';
  receiverReady = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
  await events.session_start({ reason: 'new' }, ctx); await receiverReady;
  assert.equal(await request('status'), 'idle');
  assert.equal(await request('cancel'), 'idle');
  await events.session_shutdown({ reason: 'quit' }, ctx); current = null;
  assert.deepEqual(hostExits, [0, 0]);
  assert.equal(await request('status'), 'unavailable');

  // Losing the owned host after ACK must cancel established remote capture too.
  session = 'probe-three';
  receiverReady = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
  spawned = new Promise(resolve => { resolveSpawn = resolve; });
  await events.session_start({ reason: 'new' }, ctx); await receiverReady;
  const lastStart = request('toggle'); const lastChild = await spawned;
  lastChild.emit('message', { type: 'ready' }); lastChild.emit('message', { type: 'recording' });
  assert.equal(await lastStart, 'recording');
  const revoked = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Host failure did not revoke remote capture.')), 3000);
    lastChild.once('killed', () => { clearTimeout(timer); resolve(); });
  });
  hosts.at(-1).kill(); await revoked;
  lastChild.emit('close', 1, null);
  await events.session_shutdown({ reason: 'quit' }, ctx); current = null;
  assert.equal(hostExits.length, 3);
  console.log(JSON.stringify({ passed: true, realTransport: true, realAdapter: true, fakePiAndRecorder: true, audioPlayed: false, microphoneOpened: false, duplicateNativeOwnerExit: duplicateExit, malformedClientsRejected: 3, disconnectRevokedStartup: true, hostFailureRevokedCapture: true, normalHostExits: hostExits.slice(0,2), newConversationRebound: true }));
} finally {
  await events.session_shutdown({ reason: 'quit' }, ctx);
  for (const child of children) child.emit('close', 1, null);
  if (current) await current.close();
}
