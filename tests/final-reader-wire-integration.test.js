const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const { pathToFileURL, fileURLToPath } = require('node:url');
const tick = () => new Promise(resolve => setImmediate(resolve));

test('wire acknowledgements survive remote toggle stop and capture close gates FIFO resume', async t => {
  const requested = process.env.PI_VOICE_TEST_ENTRY;
  const entry = requested?.startsWith('file:') ? fileURLToPath(requested) : path.resolve(requested || path.join(__dirname, '../voice-review.ts'));
  const { install } = await import(pathToFileURL(entry).href);
  const api = await import(pathToFileURL(path.join(path.dirname(entry), 'spike/response-speech.mjs')).href);
  const events = {}, flags = {}, receivers = [], speechChildren = [], captures = [], notices = [], branch = [];
  let captureOpen = false;
  const pi = {
    on: (n, f) => events[n] = f, registerFlag: (n, s) => flags[n] = s,
    getFlag: n => ({ 'voice-reader': 'on', 'voice-control': 'on', 'voice-tts': 'on', 'voice-busy-steering': 'on' })[n] ?? flags[n]?.default,
    registerShortcut() {}, registerCommand() {}, sendUserMessage() { throw Error('unexpected submission'); },
  };
  const ctx = { mode: 'tui', hasUI: true, isIdle: () => false, hasPendingMessages: () => false,
    sessionManager: { getSessionId: () => 's', getLeafId: () => branch.at(-1)?.id ?? 'root', getBranch: () => branch },
    ui: { getEditorText: () => '', setEditorText() {}, setStatus() {}, setWidget() {}, notify: text => notices.push(text), onTerminalInput: () => () => {} } };
  const fakePython = () => {
    assert.equal(captureOpen, false, 'speech cannot overlap capture');
    const c = new EventEmitter(); c.stdout = new EventEmitter(); c.stdout.setEncoding = () => {};
    c.stdin = new EventEmitter(); c.stdin.end = bytes => { c.input = JSON.parse(bytes.toString()); };
    c.kill = () => { c.kills = (c.kills || 0) + 1; return true; };
    c.closeFake = (code, signal) => { if (!c.closedFake) { c.closedFake = true; c.emit('close', code, signal); } };
    speechChildren.push(c); return c;
  };
  // Both speech directions are supplied by this fixture. Do not infer their
  // readiness from the presence or absence of the checkout's default assets.
  const settingsStore = { read: () => ({ sttModels: path.resolve('fixture-models'), kokoroDir: path.resolve('fixture-kokoro') }) };
  install(pi, { settingsStore, speech: { busy: api.speechBusy, stop: api.stopSpeech, whenIdle: api.waitSpeechIdle,
    startSegments: (segments, callbacks) => api.startSpeechSegments(segments, { ...callbacks, spawn: fakePython }) },
    matchesKey: () => false, isKeyRelease: () => false, isKeyRepeat: () => false,
    spawn: () => { assert.equal(api.speechBusy(), false, 'capture cannot overlap speech'); assert.equal(captureOpen, false); captureOpen = true;
      const c = new EventEmitter(); c.connected = true; c.send = () => {}; c.kill = () => { c.killed = true; };
      c.closeFake = () => { if (!c.closedFake) { c.closedFake = true; captureOpen = false; c.emit('close', 1, null); } }; captures.push(c); return c; },
    createControlReceiver: async opts => { const r = { ...opts, close: async () => {} }; receivers.push(r); return r; } });
  t.after(async () => {
    for (const c of speechChildren) c.closeFake(null, 'SIGTERM');
    for (const c of captures) c.closeFake();
    await events.session_shutdown?.({}, ctx);
    for (const c of speechChildren) c.closeFake(null, 'SIGTERM');
    assert.equal(api.speechBusy(), false, 'global speech slot released');
  });
  await events.session_start({}, ctx); await tick();
  assert.deepEqual(notices, [], 'configured fixture starts silently');
  const final = (id, text) => { const message = { role: 'assistant', timestamp: Number(id), stopReason: 'stop', content: [{ type: 'text', text }] };
    branch.push({ type: 'message', id, message }); events.agent_end({ type: 'agent_end', messages: [message] }, ctx); events.agent_settled({ type: 'agent_settled', aborted: false }, ctx); };
  const emit = (c, ...messages) => c.stdout.emit('data', messages.map(m => JSON.stringify(m) + '\n').join(''));
  const complete = c => { emit(c, { type: 'synthesizing' }); c.input.segments.forEach((_, index) => emit(c, { type: 'speaking', index }, { type: 'segment-done', index })); emit(c, { type: 'done' }); c.closeFake(0, null); };
  const text = 'a'.repeat(240) + 'b'.repeat(240) + 'c';
  final('1', text); final('2', 'next'); await tick();
  const first = speechChildren[0]; assert.ok(first.input.segments.length > 2);
  assert.equal(first.input.segments.join(''), text);
  emit(first, { type: 'synthesizing' }, { type: 'speaking', index: 0 }, { type: 'segment-done', index: 0 }, { type: 'speaking', index: 1 });
  let acknowledged = false;
  const command = () => ({ signal: new AbortController().signal, deadline: performance.now() + 5000 });
  const pending = Promise.resolve(receivers[0].onCommand('toggle', command())).then(result => { acknowledged = true; return result; });
  await tick(); assert.equal(first.kills, 1); assert.equal(captures.length, 0); assert.equal(acknowledged, false); assert.equal(api.speechBusy(), true);
  emit(first, { type: 'segment-done', index: 1 });
  assert.equal(captures.length, 0); first.closeFake(null, 'SIGTERM'); await tick();
  assert.equal(captures.length, 1); const capture = captures[0]; capture.emit('message', { type: 'ready' }); await tick(); assert.equal(acknowledged, false);
  capture.emit('message', { type: 'recording' }); assert.equal(await pending, 'recording');
  assert.equal(await receivers[0].onCommand('cancel', command()), 'cancel-requested'); await tick(); assert.equal(speechChildren.length, 1);
  capture.closeFake(); await tick(); assert.equal(speechChildren.length, 2);
  assert.deepEqual(speechChildren[1].input.segments, first.input.segments.slice(2));
  complete(speechChildren[1]); await tick(); assert.equal(speechChildren.length, 3); assert.deepEqual(speechChildren[2].input.segments, ['next']);
  complete(speechChildren[2]); await tick(); assert.equal(speechChildren.length, 3); assert.equal(api.speechBusy(), false);
  assert.deepEqual(notices, ['Dictation cancelled.']);
});
