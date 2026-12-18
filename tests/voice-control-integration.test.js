const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

// Plain Pi: there is deliberately no `pi.events` bus and no peer extension. Remote control needs BOTH an
// effective-on setting and this process's raw --voice-control on flag.
async function fixture({ flag = 'on', stored = {}, flags: extraFlags = {}, mode = 'tui', fail = false, speech, closeHook, hasUI = true, busySteering = 'off', autoSend = 'off', allowSend = false } = {}) {
  const { install } = await import(process.env.PI_VOICE_TEST_ENTRY || '../voice-review.ts');
  const events = {}, flags = {}, shortcuts = {}, children = [], receivers = [], notices = [], submissions = [];
  let session = 'one', draft = '', idle = true, terminal, controlFlag = flag;
  const pi = { on: (n, f) => events[n] = f, registerFlag: (n, s) => flags[n] = s, getFlag: n => Object.hasOwn(extraFlags, n) ? extraFlags[n] : n === 'voice-control' ? controlFlag : n === 'voice-busy-steering' ? busySteering : n === 'voice-auto-send' ? autoSend : flags[n]?.default,
    registerShortcut: (n, s) => shortcuts[n] = s.handler, registerCommand() {}, sendUserMessage(text, options) { if (!allowSend) throw Error('forbidden'); submissions.push({ text, options }); } };
  const ctx = { mode, hasUI, isIdle: () => idle, hasPendingMessages: () => false, sessionManager: { getSessionId: () => session, getLeafId: () => 'leaf', getBranch: () => [{ id: 'leaf', type: 'message', message: { role: 'user' } }] }, ui: {
    getEditorText: () => draft, setEditorText: v => draft = v, notify: t => notices.push(t), setStatus() {}, setWidget() {}, onTerminalInput: f => { terminal = f; return () => terminal = null; } } };
  const spawn = () => { const c = new EventEmitter(); c.connected = true; c.sent = []; c.send = m => c.sent.push(m); c.kill = () => c.killed = true; children.push(c); return c; };
  install(pi, { spawn, settingsStore: { read: () => structuredClone(stored), file: 'unused' }, ...(speech ? { speech } : {}), createControlReceiver: async options => { if (fail) throw Error('in use'); const r = { ...options, closed: false, async close() { if (closeHook) await closeHook(); this.closed = true; } }; receivers.push(r); return r; } });
  await events.session_start({}, ctx); await tick();
  return { ctx, events, receivers, children, notices, shortcuts, submissions, flags, setFlag: v => { controlFlag = v; }, setSession: v => session = v, setDraft: v => draft = v, setIdle: v => idle = v, key: v => terminal?.(v) };
}
const tick = () => new Promise(r => setImmediate(r));
const request = (ms = 1000) => ({ signal: new AbortController().signal, deadline: performance.now() + ms });
const cmd = (f, action, req = request()) => f.receivers.at(-1).onCommand(action, req);
async function shutdown(f) { await f.events.session_shutdown({}, f.ctx); for (const c of f.children) c.emit('close', 1, null); }

test('both the effective setting and the raw per-process flag are required; every other gate fails closed', async () => {
  for (const options of [{ flag: 'off' }, { mode: 'rpc' }, { hasUI: false },
    { flag: 'off', stored: { remoteControlEnabled: true } },                       // saved ON permits but never selects a recipient
    { flag: 'on', stored: { remoteControlEnabled: false } },                       // saved OFF overrides CLI bootstrap
    { flag: 'on', stored: { sttEnabled: false } },
    { flag: 'off', stored: { orchestratorEnabled: true, readerEnabled: true } },   // legacy stored data is inert
    { flag: 'off', flags: { 'voice-orchestrator': 'on', 'voice-orchestrator-reader': 'on' } }, // deprecated CLI flags are inert
    { flag: 'on', stored: { orchestratorEnabled: true }, flags: { 'voice-orchestrator': 'on' }, mode: 'rpc' }]) {
    const f = await fixture(options); assert.equal(f.receivers.length, 0, JSON.stringify(options)); await shutdown(f);
  }
});
test('saved absent/true/false x explicit flag off/on: absent+on is sufficient bootstrap consent, saved false always wins, saved true alone never selects a receiver', async () => {
  const expected = { absent: { off: false, on: true }, true: { off: false, on: true }, false: { off: false, on: false } };
  for (const [saved, row] of Object.entries(expected)) for (const [flag, binds] of Object.entries(row)) {
    const stored = saved === 'absent' ? {} : { remoteControlEnabled: saved === 'true' };
    const f = await fixture({ flag, stored }); assert.equal(f.receivers.length, binds ? 1 : 0, `saved ${saved}, flag ${flag}`); await shutdown(f);
  }
});
test('saved ON plus this process\'s explicit flag binds; flag alone binds when nothing is saved; legacy/deprecated names never bind', async () => {
  for (const options of [{ flag: 'on', stored: { remoteControlEnabled: true } }, { flag: 'on' }]) {
    const f = await fixture(options); assert.equal(f.receivers.length, 1); await shutdown(f);
  }
  const f = await fixture({ flag: 'off', stored: { remoteControlEnabled: true, orchestratorEnabled: true }, flags: { 'voice-orchestrator': 'on' } });
  assert.equal(f.receivers.length, 0); assert.ok(f.notices.some(n => /deprecated/i.test(n) && /no effect/i.test(n)), 'deprecated flag use is visible'); await shutdown(f);
  const g = await fixture({ flag: 'off' });
  for (const name of ['voice-orchestrator', 'voice-orchestrator-reader']) assert.match(g.flags[name].description, /DEPRECATED, no effect/);
  assert.ok(g.flags['voice-control'] && g.flags['voice-reader']); await shutdown(g);
});
test('session replacement closes, revokes and rebinds only while the explicit flag is still on', async () => {
  const f = await fixture({ stored: { remoteControlEnabled: true } }); const old = f.receivers[0]; assert.equal(f.receivers.length, 1);
  f.setSession('two'); await f.events.session_start({ reason: 'new' }, f.ctx); await tick();
  assert.equal(old.closed, true); assert.equal(f.receivers.length, 2); assert.equal(await old.onCommand('toggle', request()), 'unavailable');
  f.setFlag('off'); await f.events.session_start({ reason: 'resume' }, f.ctx); await tick();
  assert.equal(f.receivers.at(-1).closed, true); assert.equal(f.receivers.length, 2, 'no new receiver without this process\'s flag'); await shutdown(f);
});
test('remote start waits for recording ACK, helper disconnect after ACK is harmless, toggle finishes', async () => {
  const f = await fixture(); const controller = new AbortController(); let settled = false;
  const p = Promise.resolve(cmd(f, 'toggle', { signal: controller.signal, deadline: performance.now() + 1000 })).then(x => { settled = true; return x; });
  await tick(); assert.equal(f.children.length, 1); const c = f.children[0]; c.emit('message', { type: 'ready' }); await tick(); assert.equal(settled, false);
  c.emit('message', { type: 'recording' }); assert.equal(await p, 'recording'); controller.abort(); assert.notEqual(c.killed, true);
  assert.equal(await cmd(f, 'toggle'), 'finishing'); assert.deepEqual(c.sent.filter(m => m.type === 'finish'), [{ type: 'finish' }]);
  assert.equal(await cmd(f, 'toggle'), 'busy'); await shutdown(f);
});
test('warm toggle cancels and abort prevents late microphone request', async () => {
  const f = await fixture(); const p = cmd(f, 'toggle'); await tick(); const c = f.children[0];
  assert.equal(await cmd(f, 'toggle'), 'cancel-requested'); assert.equal(await p, 'cancel-requested'); c.emit('message', { type: 'ready' }); assert.equal(c.sent.length, 0); assert.equal(c.killed, true); await shutdown(f);
});
test('abort and deadline during warm prevent late recording and draft', async () => {
  for (const kind of ['abort', 'timeout']) {
    const f = await fixture(); const controller = new AbortController();
    const p = cmd(f, 'toggle', { signal: controller.signal, deadline: performance.now() + (kind === 'timeout' ? 10 : 1000) });
    const c = f.children[0]; if (kind === 'abort') controller.abort();
    assert.equal(await p, kind === 'abort' ? 'cancel-requested' : 'timeout');
    c.emit('message', { type: 'ready' }); c.emit('message', { type: 'recording' }); assert.deepEqual(c.sent, []); assert.equal(c.killed, true); await shutdown(f);
  }
});
test('draft, busy, processing and stale session reject without queued start', async () => {
  const f = await fixture(); f.setDraft('typed'); assert.equal(await cmd(f, 'status'), 'busy'); assert.equal(await cmd(f, 'toggle'), 'busy'); f.setDraft(''); f.setIdle(false); assert.equal(await cmd(f, 'status'), 'busy'); assert.equal(await cmd(f, 'toggle'), 'busy'); f.setIdle(true);
  const old = f.receivers[0]; const p = cmd(f, 'toggle'); const c = f.children[0]; c.emit('message', { type: 'ready' }); c.emit('message', { type: 'recording' }); assert.equal(await p, 'recording');
  c.emit('message', { type: 'processing', reason: 'timeout' }); assert.equal(await cmd(f, 'toggle'), 'busy'); assert.equal(f.children.length, 1);
  f.setSession('two'); assert.equal(await old.onCommand('toggle', request()), 'unavailable'); await f.events.session_shutdown({}, f.ctx); c.emit('close', 1, null);
  await f.events.session_start({ reason: 'resume' }, f.ctx); await tick(); assert.equal(await old.onCommand('toggle', request()), 'unavailable'); assert.equal(await cmd(f, 'status'), 'idle'); await shutdown(f);
});
test('losing the explicit flag at session replacement cancels external work; shutdown closes the receiver', async () => {
  const f = await fixture(); const p = cmd(f, 'toggle'); const c = f.children[0]; f.setFlag('off');
  assert.equal(await f.receivers[0].onCommand('status', request()), 'unavailable', 'a live flag change revokes the receiver immediately');
  await f.events.session_start({ reason: 'resume' }, f.ctx);
  assert.equal(await p, 'cancel-requested'); await tick(); assert.equal(c.killed, true); assert.equal(f.receivers[0].closed, true);
  await shutdown(f); assert.equal(f.receivers.length, 1);
});
test('an unconfirmed receiver close blocks reuse; local F6 and draft review still work', async () => {
  let fail = true; const f = await fixture({ closeHook: async () => { if (fail) throw Error('not confirmed'); } });
  await f.events.session_shutdown({}, f.ctx); assert.ok(f.notices.some(n => /shutdown not confirmed/.test(n)));
  fail = false; f.setSession('two'); await f.events.session_start({ reason: 'new' }, f.ctx); await tick();
  assert.equal(f.receivers.length, 1, 'broken close blocks any rebind'); f.shortcuts.f6(f.ctx); assert.equal(f.children.length, 1);
  for (const c of f.children) c.emit('close', 1, null);
});
test('speech stop must be confirmed; revocation cannot start microphone later', async () => {
  for (const revoke of [false, true]) {
    let busy = true, done; const speech = { busy: () => busy, start() { throw Error('not used'); }, stop: () => new Promise(r => done = r) };
    const f = await fixture({ speech }); // session_start also requests stop
    const p = cmd(f, 'toggle'); assert.equal(f.children.length, 0);
    if (revoke) f.key('x');
    busy = false; done(true); await tick();
    if (revoke) { assert.equal(await p, 'cancel-requested'); assert.equal(f.children.length, 0); }
    else { assert.equal(f.children.length, 1); const c = f.children[0]; c.emit('message', { type: 'ready' }); c.emit('message', { type: 'recording' }); assert.equal(await p, 'recording'); }
    await shutdown(f);
  }
});
test('rebind awaits old listener close and stale request cannot start', async () => {
  let release; const f = await fixture({ closeHook: () => new Promise(r => release = r) }); const old = f.receivers[0];
  f.setSession('two'); await f.events.session_start({ reason: 'new' }, f.ctx); await tick();
  assert.equal(f.receivers.length, 1); assert.equal(await old.onCommand('toggle', request()), 'unavailable'); assert.equal(f.children.length, 0);
  release(); await tick(); assert.equal(f.receivers.length, 2);
  const shutdown = f.events.session_shutdown({}, f.ctx); await tick(); release(); await shutdown;
});
test('receiver failure revokes remote capture, but a stale receiver cannot affect a replacement', async () => {
  const f = await fixture();
  try {
    const old = f.receivers[0]; const p = cmd(f, 'toggle'); const c = f.children[0];
    c.emit('message', { type: 'ready' }); c.emit('message', { type: 'recording' });
    assert.equal(await p, 'recording');
    old.onError(); await tick();
    assert.equal(c.killed, true, 'losing the control channel must not leave remote capture running');
    assert.equal(old.closed, true);
    c.emit('close', 1, null);
    f.setSession('two'); await f.events.session_start({ reason: 'new' }, f.ctx); await tick();
    const next = f.receivers.at(-1); assert.notEqual(next, old);
    const pending = cmd(f, 'toggle'); const replacement = f.children.at(-1);
    replacement.emit('message', { type: 'ready' }); replacement.emit('message', { type: 'recording' });
    assert.equal(await pending, 'recording');
    old.onError(); await tick();
    assert.notEqual(replacement.killed, true);
    assert.equal(next.closed, false);
  } finally { await shutdown(f); }
});

test('bind failure warns without disabling local F6', async () => {
  const f = await fixture({ fail: true }); assert.ok(f.notices.some(n => /^External voice control unavailable: endpoint already occupied or startup error\.$/.test(n)), JSON.stringify(f.notices)); f.shortcuts.f6(f.ctx); assert.equal(f.children.length, 1); await shutdown(f);
});

test('busy remote-toggle opt-in waits for recording ACK and requests one steer only after close', async () => {
  const f = await fixture({ busySteering: 'on', autoSend: 'on', allowSend: true });
  try {
    f.setIdle(false); let acknowledged = false;
    const pending = Promise.resolve(cmd(f, 'toggle')).then(status => { acknowledged = true; return status; });
    const child = f.children[0]; assert.ok(child);
    child.emit('message', { type: 'ready' }); await tick(); assert.equal(acknowledged, false);
    child.emit('message', { type: 'recording' }); assert.equal(await pending, 'recording');
    assert.equal(await cmd(f, 'toggle'), 'finishing');
    child.emit('message', { type: 'processing', reason: 'manual' });
    child.emit('message', { type: 'result', text: 'Cambia direzione' });
    assert.equal(f.submissions.length, 0);
    child.emit('close', 0, null); child.emit('close', 0, null);
    assert.deepEqual(f.submissions, [{ text: 'Cambia direzione', options: { deliverAs: 'steer', expandPromptTemplates: false } }]);
  } finally { await shutdown(f); }
});

test('busy remote cancellation before recording ACK prevents late record and dispatch', async () => {
  const f = await fixture({ busySteering: 'on', autoSend: 'on', allowSend: true });
  try {
    f.setIdle(false); const pending = cmd(f, 'toggle'); const child = f.children[0];
    assert.equal(await cmd(f, 'cancel'), 'cancel-requested');
    assert.equal(await pending, 'cancel-requested');
    child.emit('message', { type: 'ready' }); child.emit('message', { type: 'recording' });
    child.emit('message', { type: 'result', text: 'Da scartare' }); child.emit('close', 0, null);
    assert.equal(child.sent.length, 0); assert.equal(f.submissions.length, 0);
  } finally { await shutdown(f); }
});
