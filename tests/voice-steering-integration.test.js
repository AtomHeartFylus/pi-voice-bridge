const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const tick = () => new Promise(r => setImmediate(r));
const keys = { f6: '\x1b[17~', f7: '\x1b[18~', escape: '\x1b', enter: '\r' };

async function fixture(t, options = {}) {
  const { install } = await import(process.env.PI_VOICE_TEST_ENTRY || '../voice-review.ts');
  const flags = {}, events = {}, shortcuts = {}, children = [], submissions = [], speeches = [];
  let editor = '', idle = false, pending = false, session = 's', listener;
  let branch = [{ id: 'root', type: 'message', message: { role: 'user' } }];
  const ctx = { mode: 'tui', hasUI: true, isIdle: () => idle, hasPendingMessages: () => pending,
    sessionManager: { getSessionId: () => session, getBranch: () => branch, getLeafId: () => branch.at(-1)?.id ?? null },
    ui: { getEditorText: () => editor, setEditorText: v => { editor = v; }, setWidget() {}, setStatus() {}, notify() {}, onTerminalInput: fn => { listener = fn; return () => { listener = undefined; }; } } };
  const pi = { registerFlag: (n, s) => { flags[n] = s; }, getFlag: n => Object.hasOwn(options.flags || {}, n) ? options.flags[n] : flags[n]?.default,
    on: (n, fn) => { events[n] = fn; }, registerShortcut: (n, s) => { shortcuts[n] = s.handler; }, registerCommand() {},
    sendUserMessage: (text, opts) => { submissions.push({ text, opts }); options.onSend?.({ events, ctx }); if (options.sendError) throw Error('injected send failure'); } };
  const speech = { busy: () => !!options.speechBusy, stop: async () => false, start: (...args) => { speeches.push(args); throw Error('unexpected speech'); } };
  const spawn = () => { const c = new EventEmitter(); c.connected = true; c.send = () => {}; c.kill = () => { c.killed = true; return true; }; children.push(c); return c; };
  install(pi, { spawn, speech, matchesKey: (data, key) => data === keys[key], isKeyRelease: () => false, isKeyRepeat: () => false });
  await events.session_start({ type: 'session_start' }, ctx);
  t.after(async () => { events.session_shutdown({ type: 'session_shutdown' }, ctx); for (const c of children) c.emit('close', null, 'SIGTERM'); await tick(); });
  const key = data => listener?.(data);
  const start = async () => { await shortcuts.f6(ctx); assert.equal(children.length, 1, 'busy opt-in starts capture'); const c = children[0]; c.emit('message', { type: 'ready' }); c.emit('message', { type: 'recording' }); key(keys.f7); c.emit('message', { type: 'processing', reason: 'manual' }); return c; };
  const finish = (c, text = 'Domanda vocale') => { c.emit('message', { type: 'result', text }); c.emit('close', 0, null); };
  return { ctx, flags, events, shortcuts, children, submissions, speeches, key, start, finish,
    editor: () => editor, setEditor: v => { editor = v; }, setIdle: v => { idle = v; }, setPending: v => { pending = v; }, setSession: v => { session = v; }, setBranch: v => { branch = v; }, branch: () => branch };
}
const on = { 'voice-busy-steering': 'on', 'voice-auto-send': 'on' };
const steer = text => [{ text, opts: { deliverAs: 'steer', expandPromptTemplates: false } }];

test('legacy busy capture is disabled by default', async t => {
  const f = await fixture(t); assert.equal(f.flags['voice-busy-steering']?.default, 'off');
  await f.shortcuts.f6(f.ctx); assert.equal(f.children.length, 0); assert.deepEqual(f.submissions, []);
});

for (const becomesIdle of [false, true]) test(`busy auto-send steers once${becomesIdle ? ' even after idle' : ''}, without TTS`, async t => {
  const f = await fixture(t, { flags: on }); const c = await f.start();
  if (becomesIdle) f.setIdle(true);
  f.finish(c); await tick(); assert.deepEqual(f.submissions, steer('Domanda vocale')); assert.equal(f.speeches.length, 0);
  f.events.agent_end?.({ type: 'agent_end', messages: [{ role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Answer' }] }] }, f.ctx);
  f.events.agent_settled?.({ type: 'agent_settled', aborted: false }, f.ctx); assert.equal(f.speeches.length, 0);
});

test('reviewed steering draft tracks terminal edits and Enter consumes it once without TTS', async t => {
  const f = await fixture(t, { flags: { ...on, 'voice-auto-send': 'off' } }); const c = await f.start(); f.finish(c); await tick();
  assert.equal(f.editor(), 'Domanda vocale'); assert.deepEqual(f.submissions, []);
  f.key('x'); f.setEditor('Domanda vocale corretta'); await tick();
  const result = f.key(keys.enter); await tick();
  assert.equal(result?.consume, true); assert.deepEqual(f.submissions, steer('Domanda vocale corretta'));
  assert.equal(f.editor(), ''); assert.equal(f.speeches.length, 0);
  f.events.agent_settled?.({ type: 'agent_settled', aborted: false }, f.ctx); assert.equal(f.speeches.length, 0);
});

test('natural assistant and tool continuation does not invalidate capture', async t => {
  const f = await fixture(t, { flags: on }); const c = await f.start();
  f.setBranch([...f.branch(), { id: 'a', type: 'message', message: { role: 'assistant' } }, { id: 'b', type: 'message', message: { role: 'toolResult' } }]);
  f.finish(c); await tick(); assert.deepEqual(f.submissions, steer('Domanda vocale'));
});

for (const scenario of ['divergence', 'session', 'pending', 'input', 'escape']) test(`capture cannot submit after ${scenario}`, async t => {
  const f = await fixture(t, { flags: on }); const c = await f.start();
  if (scenario === 'divergence') f.setBranch([{ id: 'other', type: 'message', message: { role: 'user' } }]);
  if (scenario === 'session') f.setSession('other');
  if (scenario === 'pending') f.setPending(true);
  if (scenario === 'input') { f.key('x'); f.setEditor('concurrent input'); }
  if (scenario === 'escape') f.key(keys.escape);
  f.finish(c); await tick(); assert.deepEqual(f.submissions, []);
  if (scenario === 'input') assert.equal(f.editor(), 'concurrent input');
});

test('unconfirmed speech stop blocks busy microphone', async t => {
  const f = await fixture(t, { flags: on, speechBusy: true }); await f.shortcuts.f6(f.ctx); await tick();
  assert.equal(f.children.length, 0); assert.deepEqual(f.submissions, []);
});

for (const phase of ['warming', 'recording', 'processing']) test(`steering cancellation during ${phase} prevents dispatch`, async t => {
  const f = await fixture(t, { flags: on }); await f.shortcuts.f6(f.ctx); const c = f.children[0];
  if (phase !== 'warming') { c.emit('message', { type: 'ready' }); c.emit('message', { type: 'recording' }); }
  if (phase === 'processing') { f.key(keys.f7); c.emit('message', { type: 'processing', reason: 'manual' }); }
  f.key(keys.escape);
  c.emit('message', { type: 'ready' }); c.emit('message', { type: 'recording' });
  f.finish(c); await tick(); assert.equal(c.killed, true); assert.deepEqual(f.submissions, []);
});

for (const conflict of ['replacement', 'escape', 'navigation', 'session', 'user-branch']) test(`review steering draft loses automatic ownership after ${conflict}`, async t => {
  const f = await fixture(t, { flags: { ...on, 'voice-auto-send': 'off' } });
  const c = await f.start(); f.finish(c); await tick();
  if (conflict === 'replacement') f.setEditor('Replaced externally');
  if (conflict === 'escape') f.key(keys.escape);
  if (conflict === 'navigation') f.events.session_before_tree({}, f.ctx);
  if (conflict === 'session') f.setSession('new-session');
  if (conflict === 'user-branch') f.setBranch([...f.branch(), { id: 'another-user', type: 'message', message: { role: 'user' } }]);
  f.key(keys.enter); await tick(); assert.deepEqual(f.submissions, []);
});

test('duplicate close and reentrant lifecycle cannot retry a failed steering request', async t => {
  const f = await fixture(t, { flags: on, sendError: true, onSend: ({ events, ctx }) => {
    events.input({ source: 'extension', text: 'Domanda vocale', streamingBehavior: 'steer' }, ctx);
    events.before_agent_start({ type: 'before_agent_start', messageType: 'user' }, ctx);
  } });
  const c = await f.start(); f.finish(c); c.emit('close', 0, null); await tick();
  assert.deepEqual(f.submissions, steer('Domanda vocale'));
  assert.equal(f.speeches.length, 0);
});
