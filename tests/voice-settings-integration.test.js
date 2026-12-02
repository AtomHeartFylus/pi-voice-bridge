const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

async function fixture({ file, initial, flags = {}, decisions = [], owner = false } = {}) {
  const { install } = await import(process.env.PI_VOICE_TEST_ENTRY || '../voice-review.ts');
  const { createVoiceSettingsStore } = await import('../spike/voice-settings.mjs');
  const dir = file ? null : fs.mkdtempSync(path.join(os.tmpdir(), 'voice-settings-integration-'));
  const store = createVoiceSettingsStore({ file: file || path.join(dir, 'voice-bridge.json') });
  if (initial) store.update(initial);
  const events = {}, commands = {}, shortcuts = {}, flagSpecs = {}, children = [], notices = [], controls = [], spoken = [], sent = [];
  let session = 'session', branch = [], terminal;
  const bus = new EventEmitter();
  bus.on('pi-persona:memory-owner:v1', ({ respond }) => { if (owner) respond({ version: 1, provider: 'pi-persona', ready: true, persona: 'orchestrator', sessionId: session }); });
  const eventBus = { on: (name, callback) => { bus.on(name, callback); return () => bus.off(name, callback); }, emit: (...args) => bus.emit(...args) };
  const pi = { events: eventBus, registerFlag: (key, spec) => flagSpecs[key] = spec,
    getFlag: key => Object.hasOwn(flags, key) ? flags[key] : flagSpecs[key].default,
    on: (key, callback) => events[key] = callback,
    registerCommand: (key, spec) => commands[key] = spec.handler,
    registerShortcut: (key, spec) => shortcuts[key] = spec.handler,
    sendUserMessage: (...args) => sent.push(args) };
  const ctx = { mode: 'tui', hasUI: true, isIdle: () => true, hasPendingMessages: () => false,
    sessionManager: { getSessionId: () => session, getLeafId: () => branch.at(-1)?.id || 'root', getBranch: () => branch },
    ui: { getEditorText: () => '', setEditorText() {}, setWidget() {}, setStatus() {}, notify: (...args) => notices.push(args),
      onTerminalInput: callback => { terminal = callback; return () => terminal = undefined; },
      select: async (_title, options) => { const decision = decisions.shift(); if (typeof decision === 'function') return decision({ options, shortcuts, ctx }); if (decision === undefined) return undefined; return options.find(x => x === decision || x.startsWith(decision + ' |')) || decision; },
      input: async () => decisions.shift() } };
  const speech = { start() { throw Error('unexpected legacy playback'); },
    startSegments(segments, options) { spoken.push(segments); const closed = Promise.resolve().then(() => { segments.forEach((_, i) => options.onProgress(i + 1)); return { ok: true, completedSegments: segments.length }; }); return { closed, stop: async () => true }; },
    busy: () => false, stop: async () => true, whenIdle: async () => true };
  install(pi, { settingsStore: store, speech, spawn: (exe, args, options) => {
    const child = new EventEmitter(); child.connected = true; child.kill = () => true; child.send = message => child.packets.push(message); child.packets = []; children.push({ child, exe, args, options }); return child;
  }, createControlReceiver: async options => { controls.push(options); return { close: async () => {} }; } });
  await events.session_start({}, ctx);
  await new Promise(resolve => setImmediate(resolve));
  return { store, events, commands, shortcuts, ctx, children, notices, controls, spoken, sent, decisions,
    setSession: value => session = value,
    final: async text => { const message = { role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop', timestamp: Date.now() }; branch.push({ type: 'message', id: 'final-' + branch.length, message }); events.agent_end({ type: 'agent_end', messages: [message] }, ctx); await new Promise(resolve => setImmediate(resolve)); },
    close: async () => { for (const c of children) c.child.emit('close', 1, null); await events.session_shutdown({}, ctx); if (dir) fs.rmSync(dir, { recursive: true, force: true }); } };
}

test('UI save survives cold instance and persisted false defeats legacy on', async () => {
  const f = await fixture({ flags: { 'voice-auto-send': 'on', 'voice-orchestrator-reader': 'on' }, decisions: ['readerEnabled', 'OFF', 'Save'], owner: true });
  try {
    await f.commands['voice-settings']('', f.ctx);
    assert.deepEqual(f.store.read(), { readerEnabled: false });
    assert.ok(f.notices.some(([text]) => text.includes('JSON preference reload required: readerEnabled')));
    const cold = await fixture({ file: f.store.file, flags: { 'voice-orchestrator-reader': 'on' }, owner: true });
    try { await cold.final('Not read'); assert.equal(cold.spoken.length, 0); }
    finally { await cold.close(); }
  } finally { await f.close(); }
});

test('new UI reader choice stays inactive until cold reload and never replays old finals', async () => {
  const f = await fixture({ decisions: ['readerEnabled', 'ON', 'Save'], owner: true });
  try {
    await f.final('old final');
    await f.commands['voice-settings']('', f.ctx);
    await f.final('still legacy mode');
    assert.equal(f.spoken.length, 0);
    const cold = await fixture({ file: f.store.file, owner: true });
    try { assert.equal(cold.spoken.length, 0); await cold.final('future final'); assert.deepEqual(cold.spoken, [['future final']]); }
    finally { await cold.close(); }
  } finally { await f.close(); }
});

test('TTS and verified owner gates are independent from the saved reader choice', async () => {
  for (const options of [{ initial: { readerEnabled: true, ttsEnabled: false }, owner: true }, { initial: { readerEnabled: true, ttsEnabled: true }, owner: false }]) {
    const f = await fixture(options);
    try { await f.final('not spoken'); assert.equal(f.spoken.length, 0); assert.equal(f.children.length, 0); }
    finally { await f.close(); }
  }
});

test('STT false blocks local command and F6 and prevents remote receiver binding', async () => {
  const f = await fixture({ initial: { sttEnabled: false, orchestratorEnabled: true }, owner: true });
  try { await f.shortcuts.f6(f.ctx); await f.commands.voice('', f.ctx); assert.equal(f.children.length, 0); assert.equal(f.controls.length, 0); }
  finally { await f.close(); }
});

test('scalar UI choices apply to next capture, keep mode pending and block settings during capture', async () => {
  const f = await fixture({ decisions: ['autoSend', 'ON', 'maxSeconds', '3', 'Save'] });
  try {
    await f.commands['voice-settings']('', f.ctx);
    assert.deepEqual(f.store.read(), { autoSend: true, maxSeconds: 3 });
    assert.ok(f.notices.some(([text]) => text.includes('No reload required')));
    await f.shortcuts.f6(f.ctx);
    assert.equal(f.children.length, 1);
    f.children[0].child.emit('message', { type: 'ready' });
    assert.deepEqual(f.children[0].child.packets, [{ type: 'record', maxSeconds: 3 }]);
    await f.commands['voice-settings']('', f.ctx);
    assert.ok(f.notices.some(([text]) => text.includes('Finish voice capture')));
    assert.deepEqual(f.store.read(), { autoSend: true, maxSeconds: 3 });
  } finally { await f.close(); }
});

test('settings dialog cannot start capture and cancel writes no file', async () => {
  const f = await fixture({ decisions: [({ shortcuts, ctx }) => { shortcuts.f6(ctx); return 'Cancel'; }] });
  try { await f.commands['voice-settings']('', f.ctx); assert.equal(f.children.length, 0); assert.equal(fs.existsSync(f.store.file), false); }
  finally { await f.close(); }
});

test('stored paths apply to sanitized capture and control without leaking secrets', async () => {
  const runtime = path.resolve('settings-runtime'), models = path.resolve('settings-models'), host = path.resolve('settings-control.exe');
  const f = await fixture({ initial: { sttRuntime: runtime, sttModels: models, controlHost: host, orchestratorEnabled: true }, owner: true });
  try {
    assert.equal(f.controls[0].executablePath, host);
    await f.shortcuts.f6(f.ctx);
    const env = f.children[0].options.env;
    assert.equal(env.PI_VOICE_STT_RUNTIME, runtime); assert.equal(env.PI_VOICE_STT_MODELS, models);
    assert.equal(env.PI_VOICE_CONTROL_HOST, undefined); assert.equal(env.PI_VOICE_PYTHON, undefined);
  } finally { await f.close(); }
});

test('backend JSON values compare by content when reporting pending reload', async () => {
  const f = await fixture({initial:{sttOptions:{language:'en'},ttsCommand:process.execPath,ttsArgs:['adapter.mjs'],ttsOptions:{voice:'alternative',language:'ja'}},decisions:['autoSend','ON','Save']});
  try {
    await f.commands['voice-settings']('',f.ctx);
    assert.ok(f.notices.some(([text])=>text.includes('No reload required.')));
    assert.equal(f.notices.some(([text])=>text.includes('JSON preference reload required:')),false);
    f.notices.length=0; f.decisions.push('sttOptions','{"language":"fr"}','Save');
    await f.commands['voice-settings']('',f.ctx);
    assert.ok(f.notices.some(([text])=>text.includes('JSON preference reload required: sttOptions;')));
  } finally {await f.close();}
});

test('advanced menu same-key conflict preserves winner and draft; explicit reopen/reapply succeeds', async () => {
  let f, afterConflict;
  f = await fixture({ initial: { maxSeconds: 60 }, decisions: ['maxSeconds', '30', async () => {
    const { createVoiceSettingsStore } = await import('../spike/voice-settings.mjs');
    createVoiceSettingsStore({ file: f.store.file }).update({ maxSeconds: 90 });
    return 'Save';
  }, ({ options }) => { afterConflict = options; return 'Cancel'; }] });
  try {
    await f.commands['voice-settings']('', f.ctx);
    assert.equal(f.store.read().maxSeconds, 90, 'A stale menu must not overwrite the competing winner');
    assert.match(afterConflict.find(row => row.startsWith('maxSeconds |')), /active: 60.*stored: 60.*draft: 30/);
    assert.ok(f.notices.some(([message]) => /Save failed:.*changed.*Draft retained.*Close and reopen.*reapply/i.test(message)));
    assert.equal(f.notices.some(([message]) => message.startsWith('Saved to ')), false);
    await f.shortcuts.f6(f.ctx); f.children.at(-1).child.emit('message', { type: 'ready' });
    assert.deepEqual(f.children.at(-1).child.packets, [{ type: 'record', maxSeconds: 60 }], 'Neither stale draft nor external preferences were activated');
    f.children.at(-1).child.emit('close', 1, null);
    f.decisions.push('maxSeconds', '30', 'Save');
    await f.commands['voice-settings']('', f.ctx);
    assert.equal(f.store.read().maxSeconds, 30, 'Reopening loads the winner before explicit reapplication');
    assert.ok(f.notices.some(([message]) => message.startsWith('Saved to ') && message.includes('No reload required')));
  } finally { await f.close(); }
});

test('advanced menu preserves disjoint concurrent edit and reports only the actual pending mode', async () => {
  let f;
  f = await fixture({ initial: { maxSeconds: 60, readerEnabled: false }, decisions: ['maxSeconds', '30', async () => {
    const { createVoiceSettingsStore } = await import('../spike/voice-settings.mjs');
    createVoiceSettingsStore({ file: f.store.file }).update({ readerEnabled: true });
    return 'Save';
  }] });
  try {
    await f.commands['voice-settings']('', f.ctx);
    assert.deepEqual(f.store.read(), { maxSeconds: 30, readerEnabled: true });
    assert.ok(f.notices.some(([message]) => /JSON preference reload required: readerEnabled;/.test(message)));
    assert.equal(f.notices.some(([message]) => /Save failed:/.test(message)), false);
    assert.deepEqual(f.spoken, []);
  } finally { await f.close(); }
});

test('malformed saved data is not echoed at startup or while opening settings and setup', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'voice settings private errors ')), file = path.join(directory, 'voice-bridge.json');
  fs.writeFileSync(file, 'C7SECRET');
  const f = await fixture({ file });
  try {
    await f.commands['voice-settings']('', f.ctx);
    await f.commands['voice-bridge']('config', f.ctx);
    assert.ok(f.notices.some(([message]) => message.startsWith('Voice disabled:')));
    assert.ok(f.notices.some(([message]) => message.startsWith('Settings not applied:')));
    assert.ok(f.notices.some(([message]) => message.startsWith('VoiceBridge setup not applied:')));
    assert.doesNotMatch(JSON.stringify(f.notices), /C7SECRET/);
    assert.match(JSON.stringify(f.notices), /invalid.*settings|settings.*JSON/i);
    assert.equal(fs.readFileSync(file, 'utf8'), 'C7SECRET');
    assert.deepEqual(f.children, []);
  } finally { await f.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test('malformed concurrent disk edit fails safely with recoverable draft and original data intact', async () => {
  let f;
  f = await fixture({ initial: { maxSeconds: 60 }, decisions: ['maxSeconds', '30', () => { fs.writeFileSync(f.store.file, 'C7SECRET'); return 'Save'; }, 'Cancel'] });
  try {
    await f.commands['voice-settings']('', f.ctx);
    assert.ok(f.notices.some(([message]) => /Save failed:.*Draft retained/.test(message)));
    assert.doesNotMatch(JSON.stringify(f.notices), /C7SECRET/);
    assert.match(JSON.stringify(f.notices), /invalid|malformed/i);
    assert.equal(fs.readFileSync(f.store.file, 'utf8'), 'C7SECRET');
    assert.deepEqual(f.children, []);
  } finally { await f.close(); }
});

test('speech env wrapper preserves progress and state callbacks with a lazy environment snapshot', async () => {
  const { createConfiguredSpeech } = await import('../voice-review.ts');
  let env = { PI_VOICE_PYTHON: '/old' }; const calls = [];
  const impl = { start: (...args) => calls.push(args), startSegments: (...args) => calls.push(args), busy: () => false, stop: () => true, whenIdle: () => Promise.resolve() };
  const speech = createConfiguredSpeech(() => env, impl), onProgress = () => {}, onState = () => {};
  speech.start('text', { onState }); env = { PI_VOICE_PYTHON: '/new' }; speech.startSegments(['segment'], { onState, onProgress });
  assert.equal(calls[0][1].onState, onState); assert.equal(calls[1][1].onProgress, onProgress); assert.equal(calls[1][1].onState, onState);
  assert.deepEqual(calls[0][1].env, { PI_VOICE_PYTHON: '/old' }); assert.deepEqual(calls[1][1].env, { PI_VOICE_PYTHON: '/new' });
});
