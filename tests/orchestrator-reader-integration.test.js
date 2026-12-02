const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const tick = () => new Promise(resolve => setImmediate(resolve));

async function fixture(t, persona = 'orchestrator', extraFlags = {}, options = {}) {
  const { install } = await import(process.env.PI_VOICE_TEST_ENTRY || '../voice-review.ts');
  const { createVoiceSettingsStore } = await import('../spike/voice-settings.mjs');
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-settings-'));
  const settingsStore = createVoiceSettingsStore({ file: path.join(dir, 'settings.json') });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bus = new EventEmitter(), events = {}, flags = {}, commands = {}, shortcuts = {}, calls = [], children = [], receivers = [], notices = [], branch = [];
  let terminal, active = null, idle = true, currentPersona = persona;
  const waiters = [];
  bus.on('pi-persona:memory-owner:v1', q => q.respond({ version: 1, provider: 'pi-persona', sessionId: q.sessionId, persona: currentPersona, ready: true }));
  const pi = {
    events: { emit: (n, v) => bus.emit(n, v), on: (n, f) => { bus.on(n, f); return () => bus.off(n, f); } },
    on: (n, f) => events[n] = f, registerFlag: (n, s) => flags[n] = s,
    getFlag: n => ({ 'voice-orchestrator-reader': 'on', 'voice-orchestrator': 'on', 'voice-tts': 'on', ...extraFlags })[n] ?? flags[n]?.default,
    registerShortcut: (name, spec) => { shortcuts[name] = spec.handler; }, registerCommand: (n, s) => commands[n] = s.handler, sendUserMessage(...args) { if (options.sendUserMessage) return options.sendUserMessage(...args); throw Error('unexpected submission'); },
  };
  const ctx = { mode: 'tui', hasUI: true, isIdle: () => idle, hasPendingMessages: () => false,
    sessionManager: { getSessionId: () => 's', getLeafId: () => branch.at(-1)?.id ?? 'root', getBranch: () => branch },
    ui: { getEditorText: () => '', setEditorText() {}, setStatus() {}, setWidget() {}, notify: text => notices.push(text), onTerminalInput: f => { terminal = f; return () => { terminal = null; }; } } };
  const speech = {
    busy: () => !!active,
    whenIdle: () => active ? new Promise(r => waiters.push(r)) : Promise.resolve(),
    start() { throw Error('reader must use segmented speech'); },
    stop: async () => { if (active) active.stops++; return true; },
    startSegments(segments, callbacks) {
      assert.equal(active, null, 'speech tickets must not overlap');
      const call = { segments, callbacks, stops: 0 }; active = call;
      call.closed = new Promise(resolve => { call.close = result => {
        assert.equal(active, call); active = null; resolve(result); for (const r of waiters.splice(0)) r();
      }; });
      call.stop = async () => { call.stops++; return true; }; calls.push(call); return call;
    },
  };
  install(pi, { settingsStore, speech, scheduleSpeechBatch: options.scheduleSpeechBatch, matchesKey: (data, key) => data === ({ escape: '\x1b', f6: '\x1b[17~', f7: '\x1b[18~' })[key], isKeyRelease: () => false, isKeyRepeat: () => false,
    spawn: () => { assert.equal(active, null, 'capture must wait for actual speech close'); const c = new EventEmitter(); c.connected = true; c.send = () => {}; c.kill = () => { c.killed = true; }; children.push(c); return c; },
    createControlReceiver: async opts => { const r = { ...opts, close: async () => {} }; receivers.push(r); return r; } });
  await events.session_start({}, ctx); await tick();
  t.after(async () => { if (active) active.close({ ok: false, reason: 'cancelled', completedSegments: 0 }); for (const c of children) c.emit('close', 1, null); await events.session_shutdown({}, ctx); });
  const final = (id, text) => { const message = { role: 'assistant', timestamp: Number(id), stopReason: 'stop', content: [{ type: 'thinking', thinking: 'secret' }, { type: 'text', text }, { type: 'custom', text: 'peer secret' }] }; branch.push({ type: 'message', id, message }); events.agent_end({ type: 'agent_end', messages: [{ role: 'custom', content: 'private' }, message] }, ctx); events.agent_settled({ type: 'agent_settled', aborted: false }, ctx); };
  const finish = call => { for (let i = 1; i <= call.segments.length; i++) call.callbacks.onProgress(i); call.close({ ok: true, reason: 'completed', completedSegments: call.segments.length }); };
  return { events, flags, commands, shortcuts, ctx, calls, children, receivers, notices, settingsStore, final, finish, key: data => terminal?.(data), setIdle: v => { idle = v; }, setOwner: v => { currentPersona = v; bus.emit('pi-persona:memory-owner-changed:v1', {}); } };
}

test('a parked reader cannot interleave an ordinary logical reply between child batches', async t => {
  const deferred = []; let f, user;
  f = await fixture(t, 'other', { 'voice-auto-send': 'on' }, { scheduleSpeechBatch: callback => deferred.push(callback), sendUserMessage(text) {
    f.events.input({ type: 'input', text, source: 'extension' }, f.ctx); f.setIdle(false);
    f.events.before_agent_start({ type: 'before_agent_start', messageType: 'user', prompt: text }, f.ctx);
    user = { role: 'user', timestamp: 1, content: [{ type: 'text', text }] };
    f.ctx.sessionManager.getBranch().push({ id: 'voice-user', type: 'message', message: user });
    f.events.agent_start({ type: 'agent_start' }, f.ctx); f.events.message_start({ type: 'message_start', message: user }, f.ctx);
  } });
  f.shortcuts.f6(f.ctx); const child = f.children[0];
  child.emit('message', { type: 'ready' }); child.emit('message', { type: 'recording' }); f.key('\x1b[18~');
  child.emit('message', { type: 'processing', reason: 'manual' }); child.emit('message', { type: 'result', text: 'Voice question' }); child.emit('close', 0, null);
  const text = 'A'.repeat(512 * 16) + 'B'.repeat(512) + 'C';
  const message = { role: 'assistant', timestamp: 2, stopReason: 'stop', content: [{ type: 'text', text }] };
  f.ctx.sessionManager.getBranch().push({ id: 'voice-reply', type: 'message', message });
  f.events.message_start({ type: 'message_start', message }, f.ctx); f.events.agent_end({ type: 'agent_end', messages: [user, message] }, f.ctx);
  f.setIdle(true); f.events.agent_settled({ type: 'agent_settled', aborted: false }, f.ctx);
  assert.equal(f.calls[0].segments.length, 16); f.finish(f.calls[0]); await tick(); assert.equal(deferred.length, 1);
  f.setOwner('orchestrator'); await tick();
  const peer = { role: 'custom', customType: 'exocom_received', display: true, timestamp: 100, content: 'Peer metadata', details: { communication: { plane: 'exocom', messages: [{ text: 'Update' }] } } };
  f.events.before_agent_start({ type: 'before_agent_start', messageType: 'custom', message: peer }, f.ctx);
  f.ctx.sessionManager.getBranch().push({ id: 'peer-update', type: 'custom_message', customType: peer.customType, content: peer.content, display: true, details: peer.details });
  f.final('3', 'Queued reader final'); await tick();
  assert.equal(f.calls.length, 1, 'reader may not acquire the child-free logical gap');
  deferred.shift()(); await tick(); assert.equal(f.calls[1].segments.length, 2);
  assert.equal(f.calls.slice(0, 2).flatMap(call => call.segments).join(''), text);
  f.finish(f.calls[1]); await tick();
  assert.deepEqual(f.calls[2].segments, ['Queued reader final']); f.finish(f.calls[2]);
});

test('settings cancel wakes the queued reader after playback finishes in dialog', async t => {
  const f = await fixture(t); let closeDialog;
  f.ctx.ui.select = () => new Promise(resolve => { closeDialog = resolve; });
  f.final('1', 'First'); f.final('2', 'Second'); await tick();
  const dialog = f.commands['voice-settings']('', f.ctx); await tick();
  assert.ok(closeDialog); f.finish(f.calls[0]); await tick(); assert.equal(f.calls.length, 1);
  closeDialog(undefined); await dialog; await tick();
  assert.deepEqual(f.calls[1]?.segments, ['Second']); f.finish(f.calls[1]);
});

for (const outcome of ['throw', 'save']) test(`settings ${outcome} releases queued reader`, async t => {
  const f = await fixture(t); let release, count = 0;
  f.ctx.ui.select = async (_title, options) => {
    if (!count++) return new Promise((resolve, reject) => { release = () => outcome === 'throw' ? reject(Error('dialog failed')) : resolve(options.find(x => x === 'Save' || x.startsWith('Save |'))); });
    return undefined;
  };
  f.final('1', 'First'); f.final('2', 'Second'); await tick();
  const dialog = f.commands['voice-settings']('', f.ctx); await tick();
  f.finish(f.calls[0]); await tick(); assert.equal(f.calls.length, 1);
  release(); await dialog; await tick(); assert.deepEqual(f.calls[1]?.segments, ['Second']); f.finish(f.calls[1]);
});

test('settings save leaves reader OFF pending activation and wakes the currently enabled reader', async t => {
  const f = await fixture(t); let release, selects = 0;
  f.ctx.ui.select = async (title, choices) => {
    if (!selects++) return new Promise(resolve => { release = () => resolve(choices.find(row => row.startsWith('readerEnabled |'))); });
    return title === 'readerEnabled' ? 'OFF' : 'Save';
  };
  f.final('1', 'First'); f.final('2', 'Second'); await tick();
  const dialog = f.commands['voice-settings']('', f.ctx); await tick();
  f.finish(f.calls[0]); await tick(); assert.equal(f.calls.length, 1);
  release(); await dialog; await tick();
  assert.equal(f.settingsStore.read().readerEnabled, false);
  assert.ok(f.notices.some(text => /reload required: readerEnabled/.test(text)));
  assert.deepEqual(f.calls[1]?.segments, ['Second']); f.finish(f.calls[1]);
});

test('settings release respects an unresolved capture slot', async t => {
  const f = await fixture(t); let release;
  f.ctx.ui.select = () => new Promise(resolve => { release = resolve; });
  f.final('1', 'First'); f.final('2', 'Second'); await tick();
  const dialog = f.commands['voice-settings']('', f.ctx); await tick();
  f.shortcuts.f6(f.ctx); assert.equal(f.children.length, 0, 'settings cannot start capture');
  f.finish(f.calls[0]); await tick();
  const slot = Symbol.for('pi-voice-bridge.review-child'), previous = { child: new EventEmitter() };
  assert.equal(globalThis[slot], undefined); globalThis[slot] = previous;
  try {
    release('Cancel'); await dialog; await tick();
    assert.equal(f.calls.length, 1, 'wake must not bypass unresolved capture ownership');
  } finally { if (globalThis[slot] === previous) delete globalThis[slot]; }
  f.events.agent_settled({ type: 'agent_settled', aborted: false }, f.ctx); await tick();
  assert.deepEqual(f.calls[1]?.segments, ['Second']); f.finish(f.calls[1]);
});

test('duplicate settings completion and scheduler wakes cannot replay a queued reply', async t => {
  const f = await fixture(t); let release;
  f.ctx.ui.select = () => new Promise(resolve => { release = resolve; });
  f.final('1', 'First'); f.final('2', 'Second'); await tick();
  const dialog = f.commands['voice-settings']('', f.ctx); await tick();
  f.finish(f.calls[0]); await tick(); release('Cancel'); release('Cancel'); await dialog; await tick();
  for (let i = 0; i < 2; i++) f.events.agent_settled({ type: 'agent_settled', aborted: false }, f.ctx);
  assert.equal(f.calls.length, 2); f.finish(f.calls[1]); await tick();
  f.events.agent_settled({ type: 'agent_settled', aborted: false }, f.ctx); await tick();
  assert.equal(f.calls.length, 2);
});

test('settings release does not clear an error hold', async t => {
  const f = await fixture(t); let release;
  f.ctx.ui.select = () => new Promise(resolve => { release = resolve; });
  f.final('1', 'First'); f.final('2', 'Second'); await tick();
  const dialog = f.commands['voice-settings']('', f.ctx); await tick();
  f.calls[0].close({ ok: false, reason: 'error', completedSegments: 0 }); await tick();
  release(undefined); await dialog; await tick(); assert.equal(f.calls.length, 1);
});

for (const mode of ['user', 'shutdown', 'switch']) test(`settings release respects ${mode} inhibition`, async t => {
  const f = await fixture(t); let release;
  f.ctx.ui.select = () => new Promise(resolve => { release = resolve; });
  f.final('1', 'First'); f.final('2', 'Second'); await tick();
  const dialog = f.commands['voice-settings']('', f.ctx); await tick();
  if (mode === 'user') {
    const pause = f.commands.voice('pause', f.ctx); await tick();
    f.calls[0].close({ ok: false, reason: 'cancelled', completedSegments: 0 }); await pause;
  } else if (mode === 'shutdown') {
    const shutdown = f.events.session_shutdown({}, f.ctx); f.finish(f.calls[0]); await shutdown;
  } else {
    f.events.session_before_switch({}, f.ctx); f.finish(f.calls[0]);
  }
  await tick(); release(undefined); await dialog; await tick(); assert.equal(f.calls.length, 1);
});

test('settings release during unresolved speech and duplicate empty close does not duplicate playback', async t => {
  const f = await fixture(t); let release;
  f.ctx.ui.select = () => new Promise(resolve => { release = resolve; });
  f.final('1', 'First'); f.final('2', 'Second'); await tick();
  let dialog = f.commands['voice-settings']('', f.ctx); await tick();
  release(undefined); await dialog; await tick(); assert.equal(f.calls.length, 1);
  f.finish(f.calls[0]); await tick(); assert.deepEqual(f.calls[1]?.segments, ['Second']);
  f.finish(f.calls[1]); await tick();
  dialog = f.commands['voice-settings']('', f.ctx); await tick(); release(undefined); await dialog; await tick();
  assert.equal(f.calls.length, 2);
});

test('all finals remain FIFO across typing and wakes; equal text has distinct identity', async t => {
  const f = await fixture(t); assert.equal(f.flags['voice-orchestrator-reader']?.default, 'off'); f.setIdle(false);
  f.final('1', 'Primo'); await tick(); assert.deepEqual(f.calls[0]?.segments, ['Primo']);
  f.final('2', 'Uguale'); f.key('x'); f.events.input({ type: 'input', text: 'typed', source: 'interactive' }, f.ctx);
  f.events.before_agent_start({ type: 'before_agent_start', messageType: 'user', prompt: 'typed' }, f.ctx);
  f.events.before_agent_start({ type: 'before_agent_start', messageType: 'custom', prompt: 'wake' }, f.ctx);
  f.final('3', 'Uguale'); assert.equal(f.calls[0].stops, 0); assert.equal(f.calls.length, 1);
  f.finish(f.calls[0]); await tick(); assert.deepEqual(f.calls[1]?.segments, ['Uguale']);
  f.finish(f.calls[1]); await tick(); assert.deepEqual(f.calls[2]?.segments, ['Uguale']); f.finish(f.calls[2]);
});

test('G16 waits for actual playback close and recording ACK, then resumes unacknowledged text after capture close', async t => {
  const f = await fixture(t, 'orchestrator', { 'voice-busy-steering': 'on' }); f.setIdle(false); const text = 'a'.repeat(240) + 'b'.repeat(240) + 'c';
  f.final('1', text); f.final('2', 'next'); await tick(); const first = f.calls[0]; assert.ok(first); first.callbacks.onProgress(1);
  assert.ok(f.receivers[0]); let acknowledged = false;
  const p = Promise.resolve(f.receivers[0].onCommand('toggle', { signal: new AbortController().signal, deadline: performance.now() + 5000 })).then(x => { acknowledged = true; return x; });
  await tick(); assert.equal(first.stops, 1); assert.equal(f.children.length, 0); assert.equal(acknowledged, false);
  first.close({ ok: false, reason: 'cancelled', completedSegments: 1 }); await tick(); assert.equal(f.children.length, 1);
  const child = f.children[0]; child.emit('message', { type: 'ready' }); await tick(); assert.equal(acknowledged, false);
  child.emit('message', { type: 'recording' }); assert.equal(await p, 'recording');
  assert.equal(await f.receivers[0].onCommand('cancel', { signal: new AbortController().signal, deadline: performance.now() + 5000 }), 'cancel-requested');
  await tick(); assert.equal(f.calls.length, 1); child.emit('close', 1, null); await tick();
  assert.equal(f.calls[1]?.segments.join(''), text.slice(240)); f.finish(f.calls[1]); await tick(); assert.equal(f.calls[2]?.segments.join(''), 'next'); f.finish(f.calls[2]);
});

for (const enabled of ['on', 'off']) test(`F6 stops an actual reader with loaded flag ${enabled}, preserving only acknowledged progress`, async t => {
  const flags = { 'voice-orchestrator-reader': 'on' };
  const f = await fixture(t, 'orchestrator', flags);
  const text = 'a'.repeat(240) + 'b'.repeat(240) + 'c';
  f.final('1', text); await tick(); const first = f.calls[0];
  first.callbacks.onProgress(1);
  if (enabled === 'off') {
    flags['voice-orchestrator-reader'] = 'off';
    await f.events.session_start({}, f.ctx); await tick();
  }
  f.shortcuts.f6(f.ctx); f.shortcuts.f6(f.ctx); await tick();
  assert.equal(first.stops, 1); assert.equal(f.children.length, 0);
  first.close({ ok: false, reason: 'cancelled', completedSegments: 1 }); await tick();
  assert.equal(f.children.length, 1); assert.equal(f.calls.length, 1);
  f.children[0].emit('close', 1, null); await tick();
  if (enabled === 'on') {
    assert.equal(f.calls[1].segments.join(''), text.slice(240)); f.finish(f.calls[1]);
  } else assert.equal(f.calls.length, 1, 'a disabled reader must not resume playback');
});

for (const failure of ['false', 'reject']) test(`reader F6 stop ${failure} blocks capture including after later closure`, async t => {
  const f = await fixture(t); f.final('1', 'Preserved reader text'); await tick();
  const first = f.calls[0];
  first.stop = () => { first.stops++; return failure === 'false' ? Promise.resolve(false) : Promise.reject(new Error('fixture stop rejected')); };
  f.shortcuts.f6(f.ctx); await tick();
  assert.equal(first.stops, 1); assert.equal(f.children.length, 0);
  assert.ok(f.notices.some(text => /not confirmed/.test(text)));
  first.close({ ok: false, reason: 'cancelled', completedSegments: 0 }); await tick();
  assert.equal(f.children.length, 0);
  if (failure === 'false') { assert.equal(f.calls[1].segments.join(''), 'Preserved reader text'); f.finish(f.calls[1]); }
  else assert.equal(f.calls.length, 1, 'a rejected stop retains the error hold');
});

for (const cancellation of ['f7', 'escape', 'session']) test(`reader pending F6 cancelled by ${cancellation} never captures late`, async t => {
  const f = await fixture(t); f.final('1', 'Unplayed text'); await tick(); const first = f.calls[0];
  f.shortcuts.f6(f.ctx); await tick();
  if (cancellation === 'session') f.events.session_before_switch({}, f.ctx);
  else f.key(cancellation === 'f7' ? '\x1b[18~' : '\x1b');
  first.close({ ok: false, reason: 'cancelled', completedSegments: 0 }); await tick();
  assert.equal(first.stops, 1); assert.equal(f.children.length, 0);
  if (cancellation !== 'session') { assert.equal(f.calls[1].segments.join(''), 'Unplayed text'); f.finish(f.calls[1]); }
  else assert.equal(f.calls.length, 1, 'navigation must retain the context hold');
});

test('failure retains work and reports it without retry until explicit resume', async t => {
  const f = await fixture(t); f.final('1', 'Da riprovare'); await tick(); assert.ok(f.calls[0]);
  f.calls[0].close({ ok: false, reason: 'error', completedSegments: 0 }); await tick();
  assert.ok(f.notices.length, 'failure must be visible'); f.final('2', 'Dopo'); await tick(); assert.equal(f.calls.length, 1);
  await f.commands.voice('resume', f.ctx); await tick(); assert.equal(f.calls[1]?.segments.join(''), 'Da riprovare');
  f.finish(f.calls[1]); await tick(); assert.equal(f.calls[2]?.segments.join(''), 'Dopo'); f.finish(f.calls[2]);
});

test('a ready non-orchestrator owner cannot admit final speech', async t => {
  const f = await fixture(t, 'other'); f.final('1', 'Non leggere'); await tick(); assert.equal(f.calls.length, 0);
});

for (const stop of ['command', 'escape']) test(`voluntary ${stop} pause preserves work until explicit resume`, async t => {
  const f = await fixture(t); f.final('1', 'Da conservare'); await tick(); const first = f.calls[0];
  const paused = stop === 'command' ? f.commands.voice('pause', f.ctx) : f.key('\x1b');
  await tick(); assert.equal(first.stops, 1);
  first.close({ ok: false, reason: 'cancelled', completedSegments: 0 }); await Promise.resolve(paused); await tick();
  f.final('2', 'Successiva'); await tick(); assert.equal(f.calls.length, 1);
  await f.commands.voice('resume', f.ctx); await tick(); assert.equal(f.calls[1].segments.join(''), 'Da conservare');
  f.finish(f.calls[1]); await tick(); assert.equal(f.calls[2].segments.join(''), 'Successiva'); f.finish(f.calls[2]);
});

test('owner departure pauses recoverably and does not admit another persona final', async t => {
  const f = await fixture(t); f.final('1', 'Prima'); await tick(); const first = f.calls[0];
  f.setOwner('other'); await tick(); assert.equal(first.stops, 1);
  first.close({ ok: false, reason: 'cancelled', completedSegments: 0 }); await tick();
  f.final('2', 'Non deve entrare'); await tick(); assert.equal(f.calls.length, 1);
  f.setOwner('orchestrator'); await tick(); assert.equal(f.calls[1].segments.join(''), 'Prima');
  f.finish(f.calls[1]); await tick(); assert.equal(f.calls.length, 2);
});

for (const origin of ['F6', 'G16']) for (const interruption of ['input', 'wake']) test(`${origin} cancelled during player stop by ${interruption} resumes reader without late capture`, async t => {
  const f = await fixture(t); f.final('1', 'Residuo da conservare'); await tick(); const first = f.calls[0];
  const pending = origin === 'G16' ? f.receivers[0].onCommand('toggle', { signal: new AbortController().signal, deadline: performance.now() + 5000 }) : f.shortcuts.f6(f.ctx);
  await tick(); assert.equal(first.stops, 1); assert.equal(f.children.length, 0);
  if (interruption === 'input') f.events.input({ type: 'input', source: 'interactive', text: 'nuovo input' }, f.ctx);
  else f.events.before_agent_start({ type: 'before_agent_start', messageType: 'custom' }, f.ctx);
  first.close({ ok: false, reason: 'cancelled', completedSegments: 0 }); await Promise.resolve(pending); await tick();
  assert.equal(f.children.length, 0); assert.equal(f.calls[1].segments.join(''), 'Residuo da conservare');
  f.finish(f.calls[1]);
});

test('retained Exocom transcript timeout wakes the reader after capture has actually closed', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = await fixture(t); f.final('1', 'Residuo precedente'); await tick(); const first = f.calls[0];
  const pending = f.receivers[0].onCommand('toggle', { signal: new AbortController().signal, deadline: performance.now() + 5000 });
  first.close({ ok: false, reason: 'cancelled', completedSegments: 0 }); await tick();
  const child = f.children[0]; child.emit('message', { type: 'ready' }); child.emit('message', { type: 'recording' }); assert.equal(await pending, 'recording');
  const peer = { role: 'custom', customType: 'exocom_received', display: true, timestamp: 100, content: 'Peer metadata', details: { communication: { plane: 'exocom', messages: [{ text: 'Update' }] } } };
  f.setIdle(false); f.events.before_agent_start({ type: 'before_agent_start', messageType: 'custom', message: peer }, f.ctx);
  f.ctx.sessionManager.getBranch().push({ id: 'peer', type: 'custom_message', customType: peer.customType, content: peer.content, display: true, details: peer.details });
  assert.equal(await f.receivers[0].onCommand('toggle', { signal: new AbortController().signal, deadline: performance.now() + 5000 }), 'finishing');
  child.emit('message', { type: 'processing', reason: 'manual' }); child.emit('message', { type: 'result', text: 'Bozza da rivedere' }); child.emit('close', 0, null);
  await tick(); assert.equal(f.calls.length, 1);
  t.mock.timers.tick(30000); await tick();
  assert.equal(f.calls[1].segments.join(''), 'Residuo precedente'); f.finish(f.calls[1]);
});

test('unconfirmed G16 stop cannot open microphone or queue a late recording', async t => {
  const f = await fixture(t); f.final('1', 'Residuo'); await tick(); const first = f.calls[0];
  first.stop = async () => { first.stops++; return false; };
  const result = await f.receivers[0].onCommand('toggle', { signal: new AbortController().signal, deadline: performance.now() + 5000 });
  assert.equal(result, 'unavailable'); assert.equal(f.children.length, 0);
  first.close({ ok: false, reason: 'cancelled', completedSegments: 0 }); await tick();
  assert.equal(f.children.length, 0); assert.equal(f.calls[1].segments.join(''), 'Residuo'); f.finish(f.calls[1]);
});
