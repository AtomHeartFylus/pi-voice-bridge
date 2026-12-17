const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const tick = () => new Promise(resolve => setImmediate(resolve));

// Plain Pi: no `pi.events` bus and no peer extension. The reader is selected per Pi PROCESS by raw --voice-reader on and is further
// governed by the saved finalReaderEnabled permission/veto; saved ON alone never reads.
async function fixture(t, extraFlags = {}, options = {}) {
  const { install } = await import(process.env.PI_VOICE_TEST_ENTRY || '../voice-review.ts');
  const { createVoiceSettingsStore } = await import('../spike/voice-settings.mjs');
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reader-settings-'));
  const settingsStore = createVoiceSettingsStore({ file: path.join(dir, 'settings.json') });
  if (options.stored) settingsStore.update(options.stored);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const events = {}, flags = {}, commands = {}, commandSpecs = {}, shortcuts = {}, calls = [], children = [], receivers = [], notices = [], branch = [];
  let active = null, idle = true, session = 's';
  const terminals = new Set(), waiters = [];
  const pi = {
    on: (n, f) => events[n] = f, registerFlag: (n, s) => flags[n] = s,
    getFlag: n => ({ 'voice-reader': 'on', 'voice-control': 'on', 'voice-tts': 'on', ...extraFlags })[n] ?? flags[n]?.default,
    registerShortcut: (name, spec) => { shortcuts[name] = spec.handler; }, registerCommand: (n, s) => { commands[n] = s.handler; commandSpecs[n] = s; }, sendUserMessage(...args) { if (options.sendUserMessage) return options.sendUserMessage(...args); throw Error('unexpected submission'); },
  };
  const ctx = { mode: 'tui', hasUI: true, isIdle: () => idle, hasPendingMessages: () => false,
    sessionManager: { getSessionId: () => session, getLeafId: () => branch.at(-1)?.id ?? 'root', getBranch: () => branch },
    ui: { getEditorText: () => '', setEditorText() {}, setStatus() {}, setWidget() {}, notify: text => notices.push(text), onTerminalInput: f => { terminals.add(f); return () => terminals.delete(f); } } };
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
  install(pi, { settingsStore, speech, ...options.deps, scheduleSpeechBatch: options.scheduleSpeechBatch, matchesKey: (data, key) => data === ({ escape: '\x1b', f6: '\x1b[17~', f7: '\x1b[18~' })[key], isKeyRelease: () => false, isKeyRepeat: () => false,
    spawn: () => { assert.equal(active, null, 'capture must wait for actual speech close'); const c = new EventEmitter(); c.connected = true; c.send = () => {}; c.kill = () => { c.killed = true; }; children.push(c); return c; },
    createControlReceiver: async opts => { const r = { ...opts, close: async () => {} }; receivers.push(r); return r; } });
  await events.session_start({}, ctx); await tick();
  t.after(async () => { if (active) active.close({ ok: false, reason: 'cancelled', completedSegments: 0 }); for (const c of children) c.emit('close', 1, null); await events.session_shutdown({}, ctx); });
  const final = (id, text) => { const message = { role: 'assistant', timestamp: Number(id), stopReason: 'stop', content: [{ type: 'thinking', thinking: 'secret' }, { type: 'text', text }, { type: 'custom', text: 'peer secret' }] }; branch.push({ type: 'message', id, message }); events.agent_end({ type: 'agent_end', messages: [{ role: 'custom', content: 'private' }, message] }, ctx); events.agent_settled({ type: 'agent_settled', aborted: false }, ctx); };
  const finish = call => { for (let i = 1; i <= call.segments.length; i++) call.callbacks.onProgress(i); call.close({ ok: true, reason: 'completed', completedSegments: call.segments.length }); };
  return { events, flags, commands, commandSpecs, shortcuts, ctx, setSession: v => { session = v; }, branch, calls, children, receivers, notices, settingsStore, final, finish, key: data => { for (const listener of [...terminals]) { const result = listener(data); if (result?.consume) return result; } }, setIdle: v => { idle = v; } };
}

test('finals completed while settings is open are admitted and queued, then read only after it closes', async t => {
  const f = await fixture(t); let release; f.ctx.ui.select = () => new Promise(resolve => { release = resolve; });
  const dialog = f.commands['voice-settings']('', f.ctx); await tick(); assert.ok(release);
  f.final('1', 'Completed during the dialog'); f.final('2', 'Also during the dialog'); await tick();
  assert.equal(f.calls.length, 0, 'a dialog gates playback only');
  f.commands.voice('status', f.ctx); assert.ok(f.notices.some(text => /2 replies queued/.test(text)), 'both finals were admitted, not discarded or routed elsewhere');
  release(undefined); await dialog; await tick();
  assert.deepEqual(f.calls[0]?.segments, ['Completed during the dialog']); f.finish(f.calls[0]); await tick();
  assert.deepEqual(f.calls[1]?.segments, ['Also during the dialog']); f.finish(f.calls[1]);
});

test('an ordinary playback owner from a previous runtime blocks the reader until it actually closes', async t => {
  const key = Symbol.for('pi-voice-bridge.ordinary-playback'); let close;
  const owner = { version: 1, closed: new Promise(resolve => { close = resolve; }), stop: async () => true };
  globalThis[key] = owner; t.after(() => { if (globalThis[key] === owner) delete globalThis[key]; });
  const f = await fixture(t); f.final('1', 'Waits for the old owner'); await tick();
  assert.equal(f.calls.length, 0); delete globalThis[key]; close({ ok: true }); await tick();
  assert.deepEqual(f.calls[0]?.segments, ['Waits for the old owner']); f.finish(f.calls[0]);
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
  const sequence = ['Voice input', 'Send dictated messages automatically', 'ON', 'Back', 'Review and save', 'Save changes'];
  f.ctx.ui.select = async (title, options) => {
    assert.ok(sequence.length, `Unexpected select: ${title}`);
    const label = sequence.shift();
    const selected = options.find(row => row === label || row.startsWith(label + ' |'));
    assert.ok(selected, `Missing option ${label}`);
    if (count++ === 0) return new Promise((resolve, reject) => { release = () => outcome === 'throw' ? reject(Error('dialog failed')) : resolve(selected); });
    return selected;
  };
  f.final('1', 'First'); f.final('2', 'Second'); await tick();
  const dialog = f.commands['voice-settings']('', f.ctx); await tick();
  f.finish(f.calls[0]); await tick(); assert.equal(f.calls.length, 1);
  release(); await dialog; await tick();
  if (outcome === 'save') {
    assert.equal(sequence.length, 0, 'the real save path completed');
    assert.equal(f.settingsStore.read().autoSend, true);
    assert.ok(f.notices.some(text => text.startsWith('Saved to ')));
  }
  assert.deepEqual(f.calls[1]?.segments, ['Second']); f.finish(f.calls[1]);
});

test('settings save leaves finalReaderEnabled OFF pending activation and wakes the currently enabled reader', async t => {
  const f = await fixture(t); let release, selects = 0;
  const sequence = ['Spoken replies', 'Read other assistant replies', 'OFF', 'Back', 'Review and save', 'Save changes'];
  f.ctx.ui.select = async (title, choices) => {
    const label = sequence[selects++]; assert.notEqual(label, undefined, `Unexpected select: ${title}`);
    const selected = choices.find(row => row === label || row.startsWith(label + ' |'));
    assert.ok(selected, `Missing option ${label} in ${title}`);
    if (selects === 1) return new Promise(resolve => { release = () => resolve(selected); });
    return selected;
  };
  f.final('1', 'First'); f.final('2', 'Second'); await tick();
  const dialog = f.commands['voice-settings']('', f.ctx); await tick();
  f.finish(f.calls[0]); await tick(); assert.equal(f.calls.length, 1);
  release(); await dialog; await tick();
  assert.equal(f.settingsStore.read().finalReaderEnabled, false);
  assert.equal(f.notices.find(text => text.startsWith('Saved to '))?.match(/Preference reload required: ([^.]+)\./)?.[1], 'Read other assistant replies');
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
  const f = await fixture(t); assert.equal(f.flags['voice-reader']?.default, 'off'); f.setIdle(false);
  f.final('1', 'Primo'); await tick(); assert.deepEqual(f.calls[0]?.segments, ['Primo']);
  f.final('2', 'Uguale'); f.key('x'); f.events.input({ type: 'input', text: 'typed', source: 'interactive' }, f.ctx);
  f.events.before_agent_start({ type: 'before_agent_start', messageType: 'user', prompt: 'typed' }, f.ctx);
  f.events.before_agent_start({ type: 'before_agent_start', messageType: 'custom', prompt: 'wake' }, f.ctx);
  f.final('3', 'Uguale'); assert.equal(f.calls[0].stops, 0); assert.equal(f.calls.length, 1);
  f.finish(f.calls[0]); await tick(); assert.deepEqual(f.calls[1]?.segments, ['Uguale']);
  f.finish(f.calls[1]); await tick(); assert.deepEqual(f.calls[2]?.segments, ['Uguale']); f.finish(f.calls[2]);
});

test('remote toggle waits for actual playback close and recording ACK, then resumes unacknowledged text after capture close', async t => {
  const f = await fixture(t, { 'voice-busy-steering': 'on' }); f.setIdle(false); const text = 'a'.repeat(240) + 'b'.repeat(240) + 'c';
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
  const flags = { 'voice-reader': 'on' };
  const f = await fixture(t, flags);
  const text = 'a'.repeat(240) + 'b'.repeat(240) + 'c';
  f.final('1', text); await tick(); const first = f.calls[0];
  first.callbacks.onProgress(1);
  if (enabled === 'off') {
    flags['voice-reader'] = 'off';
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
  assert.ok(f.notices.some(text => /^Reading paused: .*Remaining text preserved; use \/voice resume to retry\.$/.test(text)), 'failure must be visible: ' + JSON.stringify(f.notices)); f.final('2', 'Dopo'); await tick(); assert.equal(f.calls.length, 1);
  await f.commands.voice('resume', f.ctx); await tick(); assert.equal(f.calls[1]?.segments.join(''), 'Da riprovare');
  f.finish(f.calls[1]); await tick(); assert.equal(f.calls[2]?.segments.join(''), 'Dopo'); f.finish(f.calls[2]);
});

test('saved absent/true/false x raw --voice-reader off/on: raw on is mandatory, absent+on bootstraps, saved false wins, saved true alone never reads', async t => {
  const expected = { absent: { off: false, on: true }, true: { off: false, on: true }, false: { off: false, on: false } };
  for (const [saved, row] of Object.entries(expected)) for (const [flag, reads] of Object.entries(row)) {
    const stored = saved === 'absent' ? {} : { finalReaderEnabled: saved === 'true' };
    const f = await fixture(t, { 'voice-reader': flag }, { stored }); f.final('1', 'Matrix text'); await tick();
    assert.equal(f.calls.length, reads ? 1 : 0, `saved ${saved}, flag ${flag}`); if (reads) f.finish(f.calls[0]);
  }
});

test('the reader is opt-in: default off, and neither deprecated flags nor legacy stored keys enable it', async t => {
  for (const [name, flags, stored] of [['flag off', { 'voice-reader': 'off' }, {}], ['deprecated flag', { 'voice-reader': 'off', 'voice-orchestrator-reader': 'on', 'voice-orchestrator': 'on' }, {}],
    ['legacy saved keys', { 'voice-reader': 'off' }, { readerEnabled: true, orchestratorEnabled: true }], ['saved OFF beats CLI on', { 'voice-reader': 'on' }, { finalReaderEnabled: false }]]) {
    const f = await fixture(t, flags, { stored }); f.final('1', 'Non leggere'); await tick(); assert.equal(f.calls.length, 0, name);
  }
  const g = await fixture(t, { 'voice-reader': 'off' }, { stored: { finalReaderEnabled: true } });
  g.final('1', 'Saved ON alone must not read'); await tick(); assert.equal(g.calls.length, 0, 'saved permission without process selection');
  await g.events.session_start({}, g.ctx); await tick(); g.final('2', 'Not even after a new session or reload-like start'); await tick(); assert.equal(g.calls.length, 0);
  const h = await fixture(t, { 'voice-reader': 'on' }, { stored: { finalReaderEnabled: true } });
  h.final('1', 'Selected and permitted reads'); await tick(); assert.deepEqual(h.calls[0]?.segments, ['Selected and permitted reads']); h.finish(h.calls[0]);
});

test('--voice-reader is declared as an explicit per-process selection, default off', async t => {
  const f = await fixture(t);
  assert.equal(f.flags['voice-reader'].default, 'off');
  const text = f.flags['voice-reader'].description;
  assert.match(text, /THIS Pi process|this Pi process/); assert.match(text, /saved/i); assert.match(text, /restart|launch/i);
  assert.match(f.flags['voice-reader'].description, /finalReaderEnabled|permission/i);
});

for (const reader of ['off', 'on']) for (const control of ['off', 'on']) test(`reader and control process selections are independent (reader ${reader}, control ${control})`, async t => {
  const f = await fixture(t, { 'voice-reader': reader, 'voice-control': control });
  f.final('1', 'Independent'); await tick();
  assert.equal(f.calls.length, reader === 'on' ? 1 : 0); assert.equal(f.receivers.length, control === 'on' ? 1 : 0);
  if (reader === 'on') f.finish(f.calls[0]);
});

test('same-process session change keeps the raw selection: new-session finals read at once, foreign queued text never plays there, and returns later', async t => {
  const f = await fixture(t);
  f.final('1', 'Old one'); await tick(); const first = f.calls[0]; assert.deepEqual(first.segments, ['Old one']);
  f.final('2', 'Old two'); await tick();
  const original = f.branch.slice();
  f.events.session_before_switch({}, f.ctx); await tick(); assert.equal(first.stops, 1);
  f.setSession('t'); f.branch.splice(0, f.branch.length, { id: 'u0', type: 'message', message: { role: 'user', content: 'hello' } });
  await f.events.session_start({}, f.ctx); await tick();
  f.final('3', 'New session'); await tick();
  assert.equal(f.calls.length, 1, 'no overlap: playback waits for the confirmed close of the previous session audio');
  first.close({ ok: false, reason: 'cancelled', completedSegments: 0 }); await tick();
  assert.deepEqual(f.calls[1]?.segments, ['New session'], 'no /voice resume or reflagging is needed; the foreign queue head is overtaken');
  f.finish(f.calls[1]); await tick();
  assert.equal(f.calls.length, 2); assert.deepEqual(f.calls.flatMap(call => call.segments).filter(text => text.startsWith('Old')), ['Old one'], 'only the interrupted original attempt, never in session t');
  f.commands.voice('status', f.ctx); assert.ok(f.notices.some(text => /2 replies queued/.test(text)), 'foreign finals are retained, not dropped');
  f.setSession('s'); f.branch.splice(0, f.branch.length, ...original);
  await f.events.session_start({}, f.ctx); await tick();
  assert.deepEqual(f.calls[2]?.segments, ['Old one']); f.finish(f.calls[2]); await tick();
  assert.deepEqual(f.calls[3]?.segments, ['Old two']); f.finish(f.calls[3]); await tick();
  assert.equal(f.calls.length, 4);
});

test('a session change in an unselected or vetoed process never starts reading', async t => {
  for (const [flags, stored] of [[{ 'voice-reader': 'off' }, { finalReaderEnabled: true }], [{ 'voice-reader': 'on' }, { finalReaderEnabled: false }]]) {
    const f = await fixture(t, flags, { stored });
    f.setSession('t'); await f.events.session_start({}, f.ctx); await tick(); f.final('1', 'Silent'); await tick(); assert.equal(f.calls.length, 0);
  }
});

test('there is no in-session reader toggle: /voice reader on|off enables nothing and opens no microphone', async t => {
  const f = await fixture(t, { 'voice-reader': 'off' });
  for (const args of ['reader on', 'reader off', 'reader']) { f.commands.voice(args, f.ctx); await tick(); }
  assert.equal(f.children.length, 0); assert.equal(f.calls.length, 0);
  assert.ok(f.notices.filter(text => /Use \/voice/.test(text)).length >= 3);
  f.final('1', 'Still not read'); await tick(); assert.equal(f.calls.length, 0);
  assert.equal(f.commandSpecs.voice.getArgumentCompletions('reader'), null); assert.deepEqual(f.commandSpecs.voice.getArgumentCompletions('').map(x => x.value), ['cancel', 'pause', 'resume', 'status']);
});

for (const [name, flags, stored, expected] of [
  ['unselected process', { 'voice-reader': 'off' }, {}, /--voice-reader on/],
  ['saved ON alone', { 'voice-reader': 'off' }, { finalReaderEnabled: true }, /saved.*cannot select|--voice-reader on/is],
  ['saved OFF with raw on', { 'voice-reader': 'on' }, { finalReaderEnabled: false }, /finalReaderEnabled.*(off|false)/is]]) test(`/voice pause|resume|status explain how to select the reader (${name})`, async t => {
  const f = await fixture(t, flags, { stored });
  for (const command of ['pause', 'resume', 'status']) {
    const before = f.notices.length; f.commands.voice(command, f.ctx); await tick();
    const text = f.notices.slice(before).join('\n'); assert.match(text, expected, command);
    if (name !== 'saved OFF with raw on') { assert.match(text, /restart|launch/i, command); assert.match(text, /\/reload/, command); }
  }
  assert.equal(f.calls.length, 0); assert.equal(f.children.length, 0);
});

test('session activation flushes a late attributable final in the actual current context without waiting for another turn', async t => {
  const f = await fixture(t), branch = f.ctx.sessionManager.getBranch();
  const message = { role: 'assistant', timestamp: 501, stopReason: 'stop', content: [{ type: 'text', text: 'Late persisted final' }] };
  f.events.agent_end({ type: 'agent_end', messages: [message] }, f.ctx); await tick();
  assert.equal(f.calls.length, 0, 'no persisted anchor yet');
  f.events.session_before_tree({}, f.ctx);
  branch.push({ type: 'message', id: 'late-final', message });
  await f.events.session_start({ reason: 'resume' }, f.ctx); await tick();
  assert.deepEqual(f.calls[0]?.segments, ['Late persisted final']); f.finish(f.calls[0]);
});

test('queue limits produce visible count-only warnings; evicted text stays in the conversation and is never echoed', async t => {
  const f = await fixture(t);
  for (let i = 1; i <= 65; i++) f.final(String(i), `Reply number ${i} SECRET${i}`);
  await tick(); assert.equal(f.calls.length, 1);
  const warning = f.notices.filter(text => /Reading queue full/.test(text));
  assert.equal(warning.length, 1); assert.match(warning[0], /1 oldest waiting reply/); assert.match(warning[0], /stays in the conversation/); assert.match(warning[0], /not be read/); assert.match(warning[0], /64/);
  assert.ok(!f.notices.some(text => /SECRET/.test(text)), 'limit events carry counts only');
  f.commands.voice('status', f.ctx); assert.ok(f.notices.some(text => /64 replies queued/.test(text)));
  f.finish(f.calls[0]); await tick(); assert.deepEqual(f.calls[1]?.segments, ['Reply number 3 SECRET3'], 'the oldest WAITING reply (2) was evicted, never the active one');
  f.finish(f.calls[1]);
});

test('an oversize final and an uncatchable capacity rejection are reported once; the collector does not retry them', async t => {
  const f = await fixture(t);
  f.final('1', 'x'.repeat(262145)); await tick();
  assert.equal(f.calls.length, 0); const oversize = f.notices.filter(text => /was not queued/.test(text));
  assert.equal(oversize.length, 1); assert.match(oversize[0], /stays in the conversation/); assert.match(oversize[0], /oversize/);
  f.final('2', 'a'.repeat(200000)); await tick(); assert.equal(f.calls.length, 1);
  f.final('3', 'b'.repeat(100000)); await tick();
  assert.equal(f.notices.filter(text => /was not queued/.test(text)).length, 2, 'active-only capacity rejects the newest final visibly');
  for (let i = 0; i < 3; i++) f.events.agent_settled({ type: 'agent_settled', aborted: false }, f.ctx);
  assert.equal(f.notices.filter(text => /was not queued/.test(text)).length, 2, 'collector returned true: no indefinite retry or repeat warning');
  f.commands.voice('status', f.ctx); assert.ok(f.notices.some(text => /1 replies queued, 0 awaiting provenance/.test(text)));
  assert.ok(!f.notices.some(text => /Final response preserved pending/.test(text)));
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

test('away, resume, still away, return: a current-branch final overtakes held finals; foreign text is never spoken on another branch and never lost', async t => {
  const f = await fixture(t); f.final('1', 'Prima'); f.final('2', 'Ramo vecchio'); await tick(); const first = f.calls[0];
  const branch = f.ctx.sessionManager.getBranch(), original = branch.slice();
  f.events.session_before_tree({}, f.ctx); await tick(); assert.equal(first.stops, 1);
  first.close({ ok: false, reason: 'cancelled', completedSegments: 0 }); await tick();
  branch.splice(0, branch.length, { id: 'sibling', type: 'message', message: { role: 'user', content: 'x' } }); // tree navigation: away
  f.final('3', 'Nuovo ramo'); await tick(); assert.equal(f.calls.length, 1, 'the context hold persists until an explicit resume');
  await f.commands.voice('resume', f.ctx); await tick();
  assert.equal(f.calls.length, 2, 'resume re-checks anchors: the current-branch final overtakes the held earlier finals');
  assert.deepEqual(f.calls[1].segments, ['Nuovo ramo']); f.finish(f.calls[1]); await tick();
  assert.equal(f.calls.length, 2, 'finals anchored only on the other branch stay held, not spoken here');
  assert.ok(f.notices.some(text => /Reading held: .*another branch or session/.test(text)));
  await f.commands.voice('resume', f.ctx); await tick(); assert.equal(f.calls.length, 2);
  await f.commands.voice('status', f.ctx); assert.ok(f.notices.some(text => /2 replies queued/.test(text)), 'order retained, nothing discarded');
  branch.splice(0, branch.length, ...original); // return to the original branch
  await f.commands.voice('resume', f.ctx); await tick();
  assert.deepEqual(f.calls[2]?.segments, ['Prima'], 'first item resumes from the start; it was never acknowledged');
  f.finish(f.calls[2]); await tick(); assert.deepEqual(f.calls[3]?.segments, ['Ramo vecchio']); f.finish(f.calls[3]); await tick();
  assert.equal(f.calls.length, 4);
  assert.equal(f.calls.flatMap(call => call.segments).filter(text => text === 'Nuovo ramo').length, 1);
});

test('a queued id that is only a non-assistant entry is not an anchor: the text is held, not read or dropped', async t => {
  const f = await fixture(t); f.setIdle(false); f.final('1', 'Prima'); await tick(); const first = f.calls[0];
  f.final('2', 'Coda'); const branch = f.ctx.sessionManager.getBranch();
  branch[branch.findIndex(entry => entry.id === '2')] = { id: '2', type: 'custom_message', customType: 'x', content: 'not an assistant message', display: true };
  f.finish(first); await tick(); assert.equal(f.calls.length, 1, 'same id but not an assistant entry is not an anchor');
  await f.commands.voice('status', f.ctx); assert.ok(f.notices.some(text => /1 replies queued/.test(text)));
});

test('a final that stopped at the model length limit is read, while errors and aborts are not', async t => {
  const f = await fixture(t);
  const send = (id, text, stopReason) => { const message = { role: 'assistant', timestamp: Number(id), stopReason, content: [{ type: 'text', text }] }; f.ctx.sessionManager.getBranch().push({ type: 'message', id, message }); f.events.agent_end({ type: 'agent_end', messages: [message] }, f.ctx); f.events.agent_settled({ type: 'agent_settled', aborted: false }, f.ctx); };
  send('1', 'Truncated by the model limit', 'length'); await tick(); assert.deepEqual(f.calls[0]?.segments, ['Truncated by the model limit']); f.finish(f.calls[0]); await tick();
  for (const [i, reason] of ['error', 'aborted', 'toolUse'].entries()) { send(String(10 + i), `must not be read ${reason}`, reason); await tick(); }
  assert.equal(f.calls.length, 1);
});

for (const origin of ['F6', 'remote']) for (const interruption of ['input', 'wake']) test(`${origin} cancelled during player stop by ${interruption} resumes reader without late capture`, async t => {
  const f = await fixture(t); f.final('1', 'Residuo da conservare'); await tick(); const first = f.calls[0];
  const pending = origin === 'remote' ? f.receivers[0].onCommand('toggle', { signal: new AbortController().signal, deadline: performance.now() + 5000 }) : f.shortcuts.f6(f.ctx);
  await tick(); assert.equal(first.stops, 1); assert.equal(f.children.length, 0);
  if (interruption === 'input') f.events.input({ type: 'input', source: 'interactive', text: 'nuovo input' }, f.ctx);
  else f.events.before_agent_start({ type: 'before_agent_start', messageType: 'custom' }, f.ctx);
  first.close({ ok: false, reason: 'cancelled', completedSegments: 0 }); await Promise.resolve(pending); await tick();
  assert.equal(f.children.length, 0); assert.equal(f.calls[1].segments.join(''), 'Residuo da conservare');
  f.finish(f.calls[1]);
});

test('incoming custom-message metadata cannot preserve remote capture, speak a reply or alter reader order', async t => {
  const f = await fixture(t); f.final('1', 'Residuo precedente'); await tick(); const first = f.calls[0];
  const pending = f.receivers[0].onCommand('toggle', { signal: new AbortController().signal, deadline: performance.now() + 5000 });
  first.close({ ok: false, reason: 'cancelled', completedSegments: 0 }); await tick();
  const child = f.children[0]; child.emit('message', { type: 'ready' }); child.emit('message', { type: 'recording' }); assert.equal(await pending, 'recording');
  const peer = { role: 'custom', customType: 'exocom_received', display: true, timestamp: 100, content: 'Peer metadata', details: { communication: { plane: 'exocom', messages: [{ text: 'Update' }] } } };
  f.setIdle(false); f.events.before_agent_start({ type: 'before_agent_start', messageType: 'custom', message: peer }, f.ctx);
  assert.equal(child.killed, true, 'a custom-message run never preserves recording');
  child.emit('close', 1, null); await tick();
  assert.equal(f.calls[1].segments.join(''), 'Residuo precedente'); f.finish(f.calls[1]); await tick(); assert.equal(f.calls.length, 2);
});

test('unconfirmed remote stop cannot open microphone or queue a late recording', async t => {
  const f = await fixture(t); f.final('1', 'Residuo'); await tick(); const first = f.calls[0];
  first.stop = async () => { first.stops++; return false; };
  const result = await f.receivers[0].onCommand('toggle', { signal: new AbortController().signal, deadline: performance.now() + 5000 });
  assert.equal(result, 'unavailable'); assert.equal(f.children.length, 0);
  first.close({ ok: false, reason: 'cancelled', completedSegments: 0 }); await tick();
  assert.equal(f.children.length, 0); assert.equal(f.calls[1].segments.join(''), 'Residuo'); f.finish(f.calls[1]);
});

test('collector eviction warns once with counts only and later reads retained finals in order, never the evicted one', async t => {
  const f = await fixture(t);
  const messages = Array.from({ length: 65 }, (_, i) => ({
    role: 'assistant', timestamp: i + 1, stopReason: 'stop',
    content: [{ type: 'text', text: `AUDIT_COLLECTOR_SENTINEL_${i + 1}` }],
  }));
  for (const message of messages) f.events.agent_end({ type: 'agent_end', messages: [message] }, f.ctx);
  await tick();
  assert.equal(f.calls.length, 0, 'unpersisted messages cannot be read');
  const warnings = f.notices.filter(text => text.startsWith('Awaiting-provenance queue full:'));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /1 oldest waiting reply/);
  assert.match(warnings[0], /limit 64 replies \/ 262144 text units/);
  assert.ok(f.notices.every(text => !text.includes('AUDIT_COLLECTOR_SENTINEL_')), 'notices never disclose transcript text');
  f.commands.voice('status', f.ctx);
  assert.match(f.notices.at(-1), /0 replies queued, 64 awaiting provenance/);
  for (const [i, message] of messages.entries()) f.branch.push({ type: 'message', id: String(i + 1), message });
  f.events.agent_settled({ type: 'agent_settled', aborted: false }, f.ctx); await tick();
  for (let i = 0; i < 64; i++) {
    assert.equal(f.calls[i]?.segments.join(''), messages[i + 1].content[0].text, `retained final #${i + 2}`);
    f.finish(f.calls[i]); await tick();
  }
  assert.equal(f.calls.length, 64, 'only retained entries are read; history is not automatically replayed');
});

// Esc ownership: the reader consumes Esc only while its OWN speech ticket is active (until actual closure). A queue that is paused,
// held, errored or merely awaiting provenance is preserved but owns no Esc; Pi must receive it to interrupt a busy agent.
const ESC = '\x1b';

test('Esc is consumed and requests a stop while the reader owns an active speech ticket, including until it actually closes', async t => {
  const f = await fixture(t); f.final('1', 'In lettura'); await tick(); const first = f.calls[0];
  assert.deepEqual(f.key(ESC), { consume: true }); await tick(); assert.equal(first.stops, 1);
  assert.deepEqual(f.key(ESC), { consume: true }, 'still stopping: closure is unconfirmed, so the reader still owns Esc'); assert.equal(first.stops, 1, 'stop is requested once');
  first.close({ ok: false, reason: 'cancelled', completedSegments: 0 }); await tick();
  assert.equal(f.calls.length, 1, 'the pause holds the queue');
});

test('after a confirmed close, later Esc while the agent is busy passes to Pi and the paused text stays queued', async t => {
  const f = await fixture(t); f.final('1', 'Da conservare'); await tick(); const first = f.calls[0];
  const paused = f.key(ESC); await tick(); first.close({ ok: false, reason: 'cancelled', completedSegments: 0 }); await tick();
  assert.deepEqual(paused, { consume: true });
  f.setIdle(false);
  for (let i = 0; i < 3; i++) assert.equal(f.key(ESC), undefined, `Esc #${i + 1} must reach Pi`);
  assert.equal(f.calls.length, 1); f.commands.voice('status', f.ctx); assert.ok(f.notices.some(text => /1 replies queued/.test(text)), 'queued text is preserved, not discarded');
  await f.commands.voice('resume', f.ctx); await tick(); assert.equal(f.calls[1].segments.join(''), 'Da conservare'); f.finish(f.calls[1]);
});

test('a voluntarily paused queue with no active speech does not consume Esc', async t => {
  const f = await fixture(t); await f.commands.voice('pause', f.ctx); f.final('1', 'In attesa'); await tick(); assert.equal(f.calls.length, 0);
  f.setIdle(false); assert.equal(f.key(ESC), undefined); assert.equal(f.key(ESC), undefined);
  f.commands.voice('status', f.ctx); assert.ok(f.notices.some(text => /1 replies queued/.test(text)));
  await f.commands.voice('resume', f.ctx); await tick(); assert.equal(f.calls[0].segments.join(''), 'In attesa'); f.finish(f.calls[0]);
});

test('a queue held only for another branch does not consume Esc and is not reordered or dropped', async t => {
  const f = await fixture(t); f.final('1', 'Ramo vecchio'); await tick();
  f.events.session_before_tree({}, f.ctx); await tick(); f.calls[0].close({ ok: false, reason: 'cancelled', completedSegments: 0 }); await tick();
  const original = f.branch.slice();
  f.branch.splice(0, f.branch.length, { id: 'sibling', type: 'message', message: { role: 'user', content: 'x' } });
  await f.commands.voice('resume', f.ctx); await tick();
  f.commands.voice('status', f.ctx); assert.ok(/holds: anchor/.test(f.notices.at(-1)), f.notices.at(-1));
  f.setIdle(false); assert.equal(f.key(ESC), undefined); assert.equal(f.key(ESC), undefined);
  assert.equal(f.calls.length, 1, 'foreign text is never spoken on this branch');
  f.setIdle(true); f.branch.splice(0, f.branch.length, ...original); await f.commands.voice('resume', f.ctx); await tick();
  assert.equal(f.calls[1]?.segments.join(''), 'Ramo vecchio'); f.finish(f.calls[1]);
});

test('a final that is only awaiting provenance does not consume Esc', async t => {
  const f = await fixture(t);
  const message = { role: 'assistant', timestamp: 1, stopReason: 'stop', content: [{ type: 'text', text: 'Senza ancora' }] };
  f.events.agent_end({ type: 'agent_end', messages: [message] }, f.ctx); f.events.agent_settled({ type: 'agent_settled', aborted: false }, f.ctx); await tick();
  f.commands.voice('status', f.ctx); assert.ok(/0 replies queued, 1 awaiting provenance/.test(f.notices.at(-1)), f.notices.at(-1));
  f.setIdle(false); assert.equal(f.key(ESC), undefined); assert.equal(f.key(ESC), undefined); assert.equal(f.calls.length, 0);
  f.commands.voice('status', f.ctx); assert.ok(/1 awaiting provenance/.test(f.notices.at(-1)), 'still preserved');
});

test('an errored reader (error hold, no active speech) does not consume Esc', async t => {
  const f = await fixture(t); f.final('1', 'Fallisce'); await tick();
  f.calls[0].close({ ok: false, reason: 'player failed', completedSegments: 0 }); await tick();
  f.setIdle(false); assert.equal(f.key(ESC), undefined); assert.equal(f.key(ESC), undefined);
  f.commands.voice('status', f.ctx); assert.ok(/1 replies queued/.test(f.notices.at(-1)) && /error/.test(f.notices.at(-1)), f.notices.at(-1));
});

test('reader pending F6 consumes Esc, cancels that intent and never starts a late capture; the queued text then reads', async t => {
  const f = await fixture(t); f.final('1', 'Non iniziato'); await tick(); const first = f.calls[0];
  f.shortcuts.f6(f.ctx); await tick();
  assert.deepEqual(f.key(ESC), { consume: true }); first.close({ ok: false, reason: 'cancelled', completedSegments: 0 }); await tick();
  assert.equal(f.children.length, 0, 'the cancelled intent must not start a capture');
  assert.equal(f.calls[1].segments.join(''), 'Non iniziato'); f.finish(f.calls[1]);
});

test('Esc during a live capture cancels that capture even when reading is paused with queued text, and keeps the text queued', async t => {
  const f = await fixture(t); await f.commands.voice('pause', f.ctx); f.final('1', 'Resta in coda'); await tick();
  f.shortcuts.f6(f.ctx); await tick(); assert.equal(f.children.length, 1);
  f.key(ESC); await tick(); assert.equal(f.children[0].killed, true, 'Esc cancels the live capture, not the reader');
  f.children[0].emit('close', 1, null); await tick();
  f.commands.voice('status', f.ctx); assert.ok(f.notices.some(text => /1 replies queued/.test(text)));
  assert.equal(f.calls.length, 0);
});

// Doctor and setup/config dialogs gate playback only (admission stays independent). Closing them by completion, cancellation or error must
// wake the queued reader exactly like the settings dialog does, without waiting for another turn, and without bypassing other holds.
function dialogDeps(kind) {
  const state = { opened: 0, release: null, fail: null, signal: null };
  const hold = (_ctx, options) => new Promise((resolve, reject) => {
    state.opened++; state.signal = options.signal;
    state.release = () => resolve(undefined); state.fail = () => reject(Error('dialog failed'));
    options.signal?.addEventListener('abort', () => resolve(undefined), { once: true });
  });
  const deps = kind === 'doctor' ? { openVoiceDoctor: hold, checkVoiceConfiguration: async () => ({ checks: [] }) }
    : { openVoiceConfig: hold, setupEngine: { createReferencePlan() { throw Error('unexpected plan'); }, executeReferencePlan() { throw Error('unexpected execution'); }, validateVoiceSetup: async () => ({ ok: true, errors: [], notes: [] }) } };
  return { state, deps };
}
const openDialog = async (f, kind, state) => {
  const running = f.commands['voice-bridge'](kind, f.ctx);
  for (let i = 0; i < 20 && !state.opened; i++) await tick();
  assert.equal(state.opened, 1, `${kind} dialog opened`);
  // Box the pending command promise: returning it directly would await dialog closure before the test can close it.
  return { running };
};
const closeDialog = (f, state, outcome) => { if (outcome === 'close') state.release(); else if (outcome === 'error') state.fail(); else f.key(ESC); };

for (const kind of ['doctor', 'config']) for (const outcome of ['close', 'cancel', 'error']) test(`a final admitted while ${kind} is open is read once after ${outcome}, without another turn`, async t => {
  const { state, deps } = dialogDeps(kind); const f = await fixture(t, {}, { deps });
  const { running } = await openDialog(f, kind, state);
  f.final('1', 'Durante il dialogo'); f.final('2', 'Anche questo'); await tick();
  assert.equal(f.calls.length, 0, 'the dialog gates playback only');
  f.commands.voice('status', f.ctx); assert.ok(/2 replies queued/.test(f.notices.at(-1)), 'both admitted, not discarded: ' + f.notices.at(-1));
  closeDialog(f, state, outcome); await running; await tick();
  assert.deepEqual(f.calls[0]?.segments, ['Durante il dialogo']); f.finish(f.calls[0]); await tick();
  assert.deepEqual(f.calls[1]?.segments, ['Anche questo']); f.finish(f.calls[1]); await tick();
  assert.equal(f.calls.length, 2, 'each final is read exactly once');
  f.events.agent_settled({ type: 'agent_settled', aborted: false }, f.ctx); await f.commands.voice('resume', f.ctx); await tick();
  assert.equal(f.calls.length, 2, 'later wakes cannot replay');
});

for (const kind of ['doctor', 'config']) for (const hold of ['user', 'context', 'capture', 'error']) test(`${kind} release does not bypass a ${hold} hold`, async t => {
  const { state, deps } = dialogDeps(kind); const f = await fixture(t, {}, { deps });
  const slot = Symbol.for('pi-voice-bridge.review-child'); let foreign;
  t.after(() => { if (foreign && globalThis[slot] === foreign) delete globalThis[slot]; });
  if (hold === 'error') { f.final('0', 'Fallisce'); await tick(); f.calls[0].close({ ok: false, reason: 'player failed', completedSegments: 0 }); await tick(); }
  const { running } = await openDialog(f, kind, state);
  if (hold === 'user') await f.commands.voice('pause', f.ctx);
  if (hold === 'context') { f.events.session_before_tree({}, f.ctx); await tick(); }
  if (hold === 'capture') { assert.equal(globalThis[slot], undefined); foreign = { child: new EventEmitter() }; globalThis[slot] = foreign; }
  f.final('1', 'Trattenuto'); await tick(); const before = f.calls.length;
  state.release(); await running; await tick();
  assert.equal(f.calls.length, before, `a ${hold} hold survives the dialog release`);
  f.commands.voice('status', f.ctx); assert.ok(/queued/.test(f.notices.at(-1)), 'text preserved: ' + f.notices.at(-1));
  if (hold === 'capture') { delete globalThis[slot]; f.events.agent_settled({ type: 'agent_settled', aborted: false }, f.ctx); await tick(); assert.equal(f.calls.at(-1).segments.join(''), 'Trattenuto'); f.finish(f.calls.at(-1)); }
  else {
    await f.commands.voice('resume', f.ctx); await tick();
    if (hold === 'error') {
      assert.equal(f.calls.at(-1).segments.join(''), 'Fallisce', 'explicit resume retries the retained failed item first');
      f.finish(f.calls.at(-1)); await tick();
    }
    assert.equal(f.calls.at(-1).segments.join(''), 'Trattenuto', 'eligible FIFO reaches the later final after the earlier item completes');
    f.finish(f.calls.at(-1));
  }
});

for (const kind of ['doctor', 'config']) test(`${kind} release does not read in a reader-selected process whose saved permission is OFF or whose TTS is off`, async t => {
  for (const stored of [{ finalReaderEnabled: false }, { ttsEnabled: false }]) {
    const { state, deps } = dialogDeps(kind); const f = await fixture(t, {}, { deps, stored });
    const { running } = await openDialog(f, kind, state); f.final('1', 'Mai letto'); await tick();
    state.release(); await running; await tick(); assert.equal(f.calls.length, 0);
  }
});

test('an unspeakable final is skipped with a text-free notice and does not block the next final', async t => {
  const f = await fixture(t);
  f.final('1', 'Raw \x1b[31mterminal\x1b[0m output'); f.final('2', 'Readable reply'); await tick();
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.calls[0].segments, ['Readable reply']);
  const notices = f.notices.filter(text => /skipped/i.test(text));
  assert.equal(notices.length, 1);
  assert.match(notices[0], /stays in the conversation/);
  assert.doesNotMatch(notices[0], /terminal|output|\x1b|\/voice resume/);
  f.commands.voice('status', f.ctx); assert.ok(!f.notices.some(text => /paused \(error\)/.test(text)), 'no error hold');
  f.finish(f.calls[0]);
});

// Collector-ingress policy: an unspeakable final is decided on its WHOLE text when it arrives, before it can evict a pending
// reply or wait for an anchor. In-memory fixture only; no audio, provider or user settings.
const unspeakableMessage = (text, timestamp) => ({ role: 'assistant', timestamp, stopReason: 'stop', content: [{ type: 'text', text }] });
const endEvent = (f, message) => f.events.agent_end({ type: 'agent_end', messages: [message] }, f.ctx);
const skipNotices = f => f.notices.filter(text => text.startsWith('Reading skipped'));
const evictionNotices = f => f.notices.filter(text => text.startsWith('Awaiting-provenance queue full'));

test('an unspeakable 65th final at a full attribution queue evicts nothing, shows one notice, and all 64 valid finals are read', async t => {
  const f = await fixture(t);
  const valid = Array.from({ length: 64 }, (_, i) => unspeakableMessage(`kept ${i}`, i + 1));
  for (const message of valid) endEvent(f, message);
  assert.equal(evictionNotices(f).length, 0);
  const bad = unspeakableMessage('bad\x1b', 65); endEvent(f, bad); await tick();
  assert.equal(evictionNotices(f).length, 0, 'the unspeakable final must not evict the oldest pending reply');
  assert.equal(skipNotices(f).length, 1);
  assert.doesNotMatch(skipNotices(f)[0], /bad|\x1b/);
  for (const [i, message] of valid.entries()) f.branch.push({ type: 'message', id: String(i + 1), message });
  f.branch.push({ type: 'message', id: '65', message: bad });
  f.events.agent_settled({ type: 'agent_settled', aborted: false }, f.ctx); await tick();
  assert.deepEqual(f.calls[0]?.segments, ['kept 0']);
  f.commands.voice('status', f.ctx); assert.match(f.notices.at(-1), /64 replies queued/);
  for (let i = 0; i < 64; i++) { assert.deepEqual(f.calls[i]?.segments, [`kept ${i}`]); f.finish(f.calls[i]); await tick(); }
  assert.equal(f.calls.length, 64);
  assert.equal(skipNotices(f).length, 1);
  assert.equal(evictionNotices(f).length, 0);
});

test('an unspeakable final whose anchor is missing does not wait for it or block a later valid final', async t => {
  const f = await fixture(t);
  endEvent(f, unspeakableMessage('bad\x1b', 3)); f.final('4', 'second good'); await tick();
  assert.equal(skipNotices(f).length, 1);
  assert.deepEqual(f.calls[0]?.segments, ['second good'], 'no /voice resume needed');
  assert.ok(!f.notices.some(text => text.startsWith('Final response preserved pending provenance')), 'nothing was held for an anchor');
  f.finish(f.calls[0]); await tick();
  f.commands.voice('status', f.ctx); assert.ok(!f.notices.at(-1).includes('paused'));
});

for (const [name, text] of [['VT', 'A. \x0b'], ['FF', 'A. \x0c'], ['VT inside', 'A\x0bB'], ['FF inside', 'A\x0cB']]) test(`a final with an isolated ${name} is skipped whole with exactly one notice and nothing is spoken`, async t => {
  const f = await fixture(t);
  f.final('1', text); await tick();
  assert.equal(skipNotices(f).length, 1);
  assert.equal(f.calls.length, 0);
});

test('tab and CRLF remain speakable and a replayed skipped message object yields no second notice', async t => {
  const f = await fixture(t);
  f.final('1', 'Column\tone.\r\nSecond line.'); await tick();
  assert.equal(skipNotices(f).length, 0);
  assert.equal(f.calls.length, 1); assert.equal(f.calls[0].segments.join(''), 'Column\tone.\r\nSecond line.'); f.finish(f.calls[0]); await tick();
  const bad = unspeakableMessage('bad\x0b', 2);
  endEvent(f, bad); endEvent(f, bad);
  f.branch.push({ type: 'message', id: '2', message: bad }); endEvent(f, bad);
  f.events.agent_settled({ type: 'agent_settled', aborted: false }, f.ctx); await tick();
  assert.equal(skipNotices(f).length, 1);
  assert.equal(f.calls.length, 1);
});
