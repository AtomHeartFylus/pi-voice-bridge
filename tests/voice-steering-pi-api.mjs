// Standalone simulation of the installed AgentSession; no network, model or audio.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import host from './pi-host.cjs';
import { EventEmitter } from 'node:events';

const { AgentSession } = await host.loadHostModule('agent');

function fixture(busy, handler = async () => ({ action: 'continue' })) {
  const s = Object.create(AgentSession.prototype);
  const calls = { steer: [], start: [], input: [], events: [] };
  Object.assign(s, {
    _isAgentRunActive: busy, _promptPreflightCount: 0,
    _steeringMessages: [], _followUpMessages: [], _eventListeners: [(event) => calls.events.push(event)],
    _extensionRunner: {
      hasHandlers: () => true,
      emitInput: async (text, images, source, streamingBehavior) => {
        calls.input.push({ text, images, source, streamingBehavior });
        return handler();
      },
    },
    _modelRuntime: { hasConfiguredAuth: () => true },
    agent: { state: { model: { provider: 'fake' } }, steer: (msg) => calls.steer.push(msg) },
    _startRun: async (trigger) => { calls.start.push(trigger); },
  });
  return { s, calls };
}

function observed(c) {
  return { input: c.input, steer: c.steer.map(m => ({ role: m.role, text: m.content[0].text })), start: c.start, events: c.events };
}

test('busy extension message queues only steering', async () => {
  const { s, calls } = fixture(true);
  assert.equal(await s.sendUserMessage('interrupt', { deliverAs: 'steer' }), undefined);
  assert.deepEqual(calls.input[0], { text: 'interrupt', images: undefined, source: 'extension', streamingBehavior: 'steer' });
  assert.equal(calls.steer.length, 1); assert.equal(calls.steer[0].content[0].text, 'interrupt');
  assert.deepEqual(s._steeringMessages, ['interrupt']); assert.equal(calls.start.length, 0);
  console.log('busy:', JSON.stringify(observed(calls)));
});

test('idle extension message starts normal user trigger', async () => {
  const { s, calls } = fixture(false);
  assert.equal(await s.sendUserMessage('hello', { deliverAs: 'steer' }), undefined);
  assert.deepEqual(calls.input[0], { text: 'hello', images: undefined, source: 'extension', streamingBehavior: undefined });
  assert.deepEqual(calls.start, [{ messageType: 'user', prompt: 'hello', images: undefined }]);
  assert.equal(calls.steer.length, 0);
  console.log('idle:', JSON.stringify(observed(calls)));
});

test('busy to idle during async input hook starts normal user trigger', async () => {
  let release, entered;
  const gate = new Promise(r => { release = r; });
  const ready = new Promise(r => { entered = r; });
  const { s, calls } = fixture(true, async () => { entered(); await gate; return { action: 'continue' }; });
  const pending = s.sendUserMessage('race', { deliverAs: 'steer' });
  await ready; assert.equal(s._promptPreflightCount, 1);
  s._isAgentRunActive = false; release(); await pending;
  assert.equal(s._promptPreflightCount, 0);
  assert.equal(calls.input[0].streamingBehavior, 'steer'); assert.equal(calls.input[0].source, 'extension');
  assert.deepEqual(calls.start, [{ messageType: 'user', prompt: 'race', images: undefined }]);
  assert.equal(calls.steer.length, 0);
  console.log('race:', JSON.stringify(observed(calls)));
});

test('handled input never queues or starts', async () => {
  const { s, calls } = fixture(true, async () => ({ action: 'handled' }));
  assert.equal(await s.sendUserMessage('consume', { deliverAs: 'steer' }), undefined);
  assert.equal(calls.steer.length, 0); assert.equal(calls.start.length, 0);
  console.log('handled:', JSON.stringify(observed(calls)));
});

test('transformed input is queued as transformed text', async () => {
  const { s, calls } = fixture(true, async () => ({ action: 'transform', text: 'rewritten' }));
  await s.sendUserMessage('original', { deliverAs: 'steer' });
  assert.equal(calls.steer.length, 1); assert.equal(calls.steer[0].content[0].text, 'rewritten');
  assert.equal(calls.start.length, 0);
  console.log('transformed:', JSON.stringify(observed(calls)));
});

test('busy without delivery mode rejects', async () => {
  const { s, calls } = fixture(true);
  await assert.rejects(s.sendUserMessage('no mode'), /Specify streamingBehavior/);
  assert.equal(calls.steer.length, 0); assert.equal(calls.start.length, 0);
  console.log('missing mode: rejected');
});

for (const finishFirst of [false, true]) test(`VoiceBridge capture dispatches through real Pi API${finishFirst ? ' after becoming idle' : ' while busy'}`, async () => {
  const { install } = await import(process.env.PI_VOICE_TEST_ENTRY || new URL('../voice-review.ts', import.meta.url).href);
  const flags = {}, events = {}, shortcuts = {}, children = [], deliveries = [];
  let editor = '', terminal;
  const { s, calls } = fixture(true, async () => {
    const input = calls.input.at(-1);
    events.input({ source: input.source, text: input.text, streamingBehavior: input.streamingBehavior }, ctx);
    return { action: 'continue' };
  });
  const ctx = { mode: 'tui', hasUI: true, isIdle: () => !s.isStreaming, hasPendingMessages: () => false,
    sessionManager: { getSessionId: () => 'same-session', getLeafId: () => 'root', getBranch: () => [{ id: 'root', type: 'message', message: { role: 'user' } }] },
    ui: { getEditorText: () => editor, setEditorText: v => { editor = v; }, notify() {}, setStatus() {}, setWidget() {}, onTerminalInput: fn => { terminal = fn; return () => { terminal = null; }; } } };
  const pi = { registerFlag: (name, spec) => { flags[name] = spec; }, getFlag: name => ['voice-busy-steering', 'voice-auto-send'].includes(name) ? 'on' : flags[name]?.default,
    on: (name, fn) => { events[name] = fn; }, registerShortcut: (name, spec) => { shortcuts[name] = spec.handler; }, registerCommand() {},
    sendUserMessage: (text, options) => { deliveries.push(s.sendUserMessage(text, options)); } };
  const spawn = () => { const child = new EventEmitter(); child.connected = true; child.send = () => {}; child.kill = () => true; children.push(child); return child; };
  install(pi, { spawn, speech: { busy: () => false, stop: async () => true, start() { throw Error('No steering speech'); } } });
  await events.session_start({}, ctx);
  try {
    await shortcuts.f6(ctx); assert.equal(children.length, 1); const child = children[0];
    child.emit('message', { type: 'ready' }); child.emit('message', { type: 'recording' });
    terminal('\u001b[18~'); child.emit('message', { type: 'processing', reason: 'manual' });
    child.emit('message', { type: 'result', text: 'Cambia priorita' });
    assert.equal(deliveries.length, 0);
    if (finishFirst) s._isAgentRunActive = false;
    child.emit('close', 0, null); await Promise.all(deliveries);
    assert.equal(deliveries.length, 1);
    assert.equal(calls.steer.length, finishFirst ? 0 : 1); assert.equal(calls.start.length, finishFirst ? 1 : 0);
    assert.equal(calls.input[0].source, 'extension');
    assert.equal(calls.input[0].streamingBehavior, finishFirst ? undefined : 'steer');
  } finally { await events.session_shutdown({}, ctx); for (const child of children) child.emit('close', 1, null); }
});
