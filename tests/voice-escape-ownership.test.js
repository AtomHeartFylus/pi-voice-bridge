const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tick = () => new Promise(resolve => setImmediate(resolve));
const slot = Symbol.for('pi-voice-bridge.speech-child');
const ordinarySlot = Symbol.for('pi-voice-bridge.ordinary-playback');

async function fixture(t, reader = 'on', previousReader = false) {
  const api = await import('../spike/response-speech.mjs');
  const { install } = await import('../voice-review.ts');
  const { createVoiceSettingsStore } = await import('../spike/voice-settings.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'escape-ownership-'));
  const children = [], timers = [], events = {}, flags = {}, commands = {}, branch = [], terminals = new Set();
  assert.equal(globalThis[slot], undefined); assert.equal(globalThis[ordinarySlot], undefined);
  const deps = { env: {}, setTimer: (fn, ms) => { const timer = { fn, ms }; timers.push(timer); return timer; }, clearTimer: timer => { timer.cleared = true; },
    spawn: () => { const c = new EventEmitter(); c.stdout = new EventEmitter(); c.stdout.setEncoding = () => {}; c.stdin = new EventEmitter(); c.stdin.end = b => { c.request = JSON.parse(b.toString()); }; c.kill = () => { c.kills++; return true; }; c.kills = 0; c.didClose = false; children.push(c); return c; } };
  const speech = { busy: api.speechBusy, whenIdle: api.waitSpeechIdle, stop: api.stopSpeech,
    start: (text, callbacks) => api.startSpeech(text, { ...deps, ...callbacks }),
    startSegments: (segments, callbacks) => api.startSpeechSegments(segments, { ...deps, ...callbacks }) };
  let oldEvents, oldCtx;
  if (previousReader) {
    oldEvents = {}; const oldFlags = {}, oldBranch = [], oldTerminals = new Set();
    const oldPi = { on: (n, f) => { oldEvents[n] = f; }, registerFlag: (n, s) => { oldFlags[n] = s; },
      getFlag: n => ({ 'voice-reader': 'on', 'voice-tts': 'on', 'voice-control': 'off' })[n] ?? oldFlags[n]?.default,
      registerShortcut() {}, registerCommand() {}, sendUserMessage() { throw Error('unexpected submission'); } };
    oldCtx = { mode: 'tui', hasUI: true, isIdle: () => true, hasPendingMessages: () => false,
      sessionManager: { getSessionId: () => 'old', getLeafId: () => oldBranch.at(-1)?.id ?? 'root', getBranch: () => oldBranch },
      ui: { getEditorText: () => '', setEditorText() {}, setStatus() {}, setWidget() {}, notify() {}, onTerminalInput: f => { oldTerminals.add(f); return () => oldTerminals.delete(f); } } };
    install(oldPi, { speech, settingsStore: createVoiceSettingsStore({ file: path.join(dir, 'old-settings.json') }), spawn: () => { throw Error('unexpected capture'); } });
    await oldEvents.session_start({}, oldCtx); await tick();
    const message = { role: 'assistant', timestamp: 1, stopReason: 'stop', content: [{ type: 'text', text: 'Previous runtime audio' }] };
    oldBranch.push({ type: 'message', id: '1', message }); oldEvents.agent_end({ type: 'agent_end', messages: [message] }, oldCtx);
    oldEvents.agent_settled({ type: 'agent_settled', aborted: false }, oldCtx); await tick();
  } else api.startSpeechSegments(['Previous runtime audio'], deps);
  const prior = children[0]; const retained = globalThis[slot]; assert.ok(prior); assert.ok(retained);
  let stopCalls = 0; const realStop = retained.stop.bind(retained);
  retained.stop = () => { stopCalls++; return realStop(); };
  // Retain the real ticket until actual close, including after shutdown's stop request.
  let priorStop;
  if (previousReader) { await oldEvents.session_shutdown({}, oldCtx); priorStop = retained.closed; }
  else priorStop = retained.stop();
  assert.equal(prior.kills, 1); assert.equal(api.speechBusy(), true);
  const pi = { on: (n, f) => { events[n] = f; }, registerFlag: (n, s) => { flags[n] = s; },
    getFlag: n => ({ 'voice-reader': reader, 'voice-tts': 'on', 'voice-control': 'off' })[n] ?? flags[n]?.default,
    registerShortcut() {}, registerCommand: (n, spec) => { commands[n] = spec.handler; }, sendUserMessage() { throw Error('unexpected submission'); } };
  const ctx = { mode: 'tui', hasUI: true, isIdle: () => true, hasPendingMessages: () => false,
    sessionManager: { getSessionId: () => 's', getLeafId: () => branch.at(-1)?.id ?? 'root', getBranch: () => branch },
    ui: { getEditorText: () => '', setEditorText() {}, setStatus() {}, setWidget() {}, notify() {}, onTerminalInput: f => { terminals.add(f); return () => terminals.delete(f); } } };
  install(pi, { speech, settingsStore: createVoiceSettingsStore({ file: path.join(dir, 'settings.json') }),
    matchesKey: (data, key) => data === ({ escape: '\x1b', f6: '\x1b[17~', f7: '\x1b[18~' })[key], isKeyRelease: () => false, isKeyRepeat: () => false,
    spawn: () => { throw Error('unexpected capture'); } });
  const close = c => { if (!c.didClose) { c.didClose = true; c.emit('close', null, 'SIGTERM'); } };
  t.after(async () => { for (const c of children) close(c); await tick(); await events.session_shutdown({}, ctx); fs.rmSync(dir, { recursive: true, force: true }); });
  await events.session_start({}, ctx); await tick();
  const baselineStops = stopCalls;
  const final = (id, text) => { const message = { role: 'assistant', timestamp: Number(id), stopReason: 'stop', content: [{ type: 'text', text }] }; branch.push({ type: 'message', id, message }); events.agent_end({ type: 'agent_end', messages: [message] }, ctx); events.agent_settled({ type: 'agent_settled', aborted: false }, ctx); };
  const key = () => { for (const listener of [...terminals]) { const result = listener('\x1b'); if (result?.consume) return true; } return false; };
  const complete = c => { c.stdout.emit('data', '{"type":"synthesizing"}\n'); for (let i = 0; i < c.request.segments.length; i++) c.stdout.emit('data', `{"type":"speaking","index":${i}}\n{"type":"segment-done","index":${i}}\n`); c.stdout.emit('data', '{"type":"done"}\n'); c.didClose = true; c.emit('close', 0, null); };
  return { api, children, prior, retained, priorStop, events, ctx, commands, final, key, close, complete, stopDelta: () => stopCalls - baselineStops };
}

test('selected reader passes repeated Escape with inherited audio and no queued final', async t => {
  const f = await fixture(t); const results = [f.key(), f.key(), f.key()]; await tick();
  assert.equal(f.stopDelta(), 0, 'no additional retained-ticket stop calls'); assert.equal(f.prior.kills, 1); assert.equal(globalThis[slot], f.retained); assert.equal(f.children.length, 1);
  assert.deepEqual(results, [false, false, false], 'Escape belongs to Pi when only inherited audio remains');
});

test('selected reader passes Escape without discarding waiting final or reusing audio before close', async t => {
  const f = await fixture(t); const text = 'First sentence. ' + 'Unabridged text '.repeat(30) + 'End.';
  f.final('1', text); await tick(); const results = [f.key(), f.key(), f.key()]; await tick();
  assert.equal(f.stopDelta(), 0, 'no additional retained-ticket stop calls'); assert.equal(f.children.length, 1); assert.equal(f.prior.kills, 1); assert.equal(globalThis[slot], f.retained);
  f.close(f.prior); await f.priorStop; await tick(); await tick();
  assert.equal(f.children.length, 2); assert.equal(f.children[1].request.segments.join(''), text);
  f.complete(f.children[1]); await tick(); f.events.agent_settled({ type: 'agent_settled', aborted: false }, f.ctx); await tick();
  assert.equal(f.children.length, 2, 'final is read once');
  assert.deepEqual(results, [false, false, false], 'Escape must pass while reader has no current ticket');
});

test('explicit user pause holds waiting final across inherited close', async t => {
  const f = await fixture(t); f.final('1', 'Keep this final queued'); await tick(); const results = [f.key(), f.key(), f.key()]; await tick();
  assert.equal(f.stopDelta(), 0, 'no additional retained-ticket stop calls');
  await f.commands.voice('pause', f.ctx); f.close(f.prior); await f.priorStop; await tick(); await tick();
  assert.equal(f.children.length, 1); assert.equal(f.prior.kills, 1);
  assert.deepEqual(results, [false, false, false], 'inherited audio is not a current reader ticket');
});

test('reader off consumes Escape and requests stop on inherited audio', async t => {
  const f = await fixture(t, 'off');
  assert.equal(f.key(), true); await tick(); assert.equal(f.stopDelta(), 1); assert.equal(f.prior.kills, 1); assert.equal(globalThis[slot], f.retained);
});

test('actionable previous ordinary owner consumes Escape and requests its stop', async t => {
  const f = await fixture(t); let requests = 0, release;
  const owner = { version: 1, closed: new Promise(r => { release = r; }), stop: async () => { requests++; return true; } };
  globalThis[ordinarySlot] = owner; t.after(() => { if (globalThis[ordinarySlot] === owner) delete globalThis[ordinarySlot]; release(); });
  assert.equal(f.key(), true); await tick(); assert.equal(requests, 1); assert.equal(f.prior.kills, 1);
});

for (const mode of ['unsupported version', 'missing stop']) test(`${mode} ordinary owner remains a barrier but does not claim Escape`, async t => {
  const f = await fixture(t); f.close(f.prior); await f.priorStop; await tick();
  let requests = 0, release;
  const owner = { version: mode === 'unsupported version' ? 2 : 1, closed: new Promise(r => { release = r; }) };
  if (mode === 'unsupported version') owner.stop = () => { requests++; return Promise.resolve(true); };
  globalThis[ordinarySlot] = owner;
  t.after(() => { if (globalThis[ordinarySlot] === owner) delete globalThis[ordinarySlot]; release(); });
  f.final('1', 'Must wait behind unrecognized owner'); await tick();
  const results = [f.key(), f.key(), f.key()]; await tick();
  assert.equal(requests, 0); assert.equal(globalThis[ordinarySlot], owner); assert.equal(f.children.length, 1, 'unknown owner still blocks playback');
  assert.deepEqual(results, [false, false, false], 'unactionable owner must not claim Escape');
});

test('new runtime passes Escape after previous reader shutdown requested stop but child has not closed', async t => {
  const f = await fixture(t, 'on', true); const results = [f.key(), f.key(), f.key()]; await tick();
  assert.equal(f.stopDelta(), 0, 'no additional retained-ticket stop calls');
  assert.equal(f.prior.kills, 1); assert.equal(globalThis[slot], f.retained); assert.equal(f.api.speechBusy(), true);
  assert.deepEqual(results, [false, false, false], 'inherited reader is not this runtime’s ticket');
});

test('current reader ticket consumes Escape once and remains owned until close', async t => {
  const f = await fixture(t); f.close(f.prior); await f.priorStop; await tick();
  f.final('1', 'Current reader speech'); await tick(); const current = f.children[1]; assert.ok(current);
  assert.equal(f.key(), true); await tick(); assert.equal(current.kills, 1); assert.equal(f.api.speechBusy(), true);
  assert.equal(f.key(), true); await tick(); assert.equal(current.kills, 1); assert.equal(f.api.speechBusy(), true);
  f.close(current); await tick(); assert.equal(f.api.speechBusy(), false);
});
