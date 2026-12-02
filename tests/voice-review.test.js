const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

async function fixture(options = {}) {
  const { install } = await import('../voice-review.ts');
  const events = {}, commands = {}, shortcuts = {}, children = [], sent = [], writes = [], notices = [], flags = {}, submitted = [];
  let selects = 0, widget;
  const timeline = [];
  const pi = { registerFlag: (n, spec) => { flags[n] = spec; }, getFlag: n => Object.hasOwn(options.flags || {}, n) ? options.flags[n] : flags[n]?.default,
    registerShortcut: (n, x) => { shortcuts[n] = x.handler; }, on: (n, f) => { events[n] = f; }, registerCommand: (n, x) => { commands[n] = x.handler; },
    sendUserMessage: (text, opts) => { if (!options.allowSend) throw Error('send forbidden'); submitted.push({ text, opts }); options.onSubmit?.({ events, ctx }); }, sendMessage: () => { throw Error('send forbidden'); } };
  let draft = '', idle = true, pending = false, session = 's', leaf = 'l', choose, listener;
  const ctx = { mode: 'tui', hasUI: true, isIdle: () => idle, hasPendingMessages: () => pending,
    sessionManager: { getSessionId: () => session, getLeafId: () => leaf },
    ui: { getEditorText: () => draft, setEditorText: t => { writes.push(t); draft = t; }, notify: text => { notices.push(text); timeline.push(['notify', text]); }, setStatus() {},
      setWidget: (key, lines) => { assert.equal(key, 'voice-review'); widget = lines; timeline.push(['widget', lines]); },
      onTerminalInput: f => { listener = f; return () => { listener = null; }; },
      select: (title, options, opts) => { selects++; assert.deepEqual(options, ['Cancel', 'Record']); assert.ok(opts.timeout && opts.signal); return new Promise(r => { choose = r; opts.signal.addEventListener('abort', () => r(undefined), { once: true }); }); } } };
  const spawn = (exe, args, opts) => { const child = new EventEmitter(); child.connected = true; child.manualMode = args.includes('--pi-ipc-manual');
    child.on('message', message => { if (message.type === 'processing') child.processingAck = true; });
    child.send = x => { if (x.type === 'finish') child.finishRequested = true; sent.push(x); timeline.push(['send', x]); }; child.kill = () => { timeline.push(['kill']); child.killed = true; return true; }; children.push({ child, exe, args, opts }); return child; };
  const packets = { f6: ['\x1b[17~', '\x1b[17;1:2~', '\x1b[17;1:3~'], f7: ['\x1b[18~', '\x1b[18;1:2~', '\x1b[18;1:3~'] };
  install(pi, { spawn, isKeyRelease: data => data === '\x1b[13;1:3u' || /;1:3~$/.test(data), isKeyRepeat: data => /;1:2~$/.test(data), matchesKey: (data, key) => packets[key]?.includes(data) }); await events.session_start({}, ctx);
  return { events, commands, shortcuts, ctx, children, sent, writes, notices, timeline, flags, submitted, widget: () => widget, selectCount: () => selects, setDraft: v => draft = v, setIdle: v => idle = v, setPending: v => pending = v, setSession: v => session = v, setLeaf: v => leaf = v, choose: v => choose(v), key: (data = 'x') => listener?.(data) };
}
test('capture forwards explicit STT paths but not unrelated environment secrets', async () => {
  const values = { PI_VOICE_STT_RUNTIME: path.resolve('runtime-fixture'), PI_VOICE_STT_MODELS: path.resolve('models-fixture'), VOICE_TEST_SECRET: 'must-not-leak' };
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  let f;
  try {
    Object.assign(process.env, values);
    f = await fixture();
    await f.shortcuts.f6(f.ctx);
    assert.equal(f.children.length, 1);
    assert.equal(f.children[0].opts.env.PI_VOICE_STT_RUNTIME, values.PI_VOICE_STT_RUNTIME);
    assert.equal(f.children[0].opts.env.PI_VOICE_STT_MODELS, values.PI_VOICE_STT_MODELS);
    assert.equal(f.children[0].opts.env.VOICE_TEST_SECRET, undefined);
  } finally {
    f?.children.forEach(({ child }) => child.emit('close', 1, null));
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});
test('voice settings parser validates exact opt-in and bounded integer seconds', async () => {
  const { parseVoiceSettings } = await import('../voice-review.ts');
  for (const seconds of ['1', '12', '60', '61', '300']) {
    assert.deepEqual(parseVoiceSettings('off', seconds), { autoSend: false, maxSeconds: Number(seconds) });
    assert.deepEqual(parseVoiceSettings('on', seconds), { autoSend: true, maxSeconds: Number(seconds) });
  }
  for (const value of ['false', 'true', true, false, undefined, 'ON', '']) assert.throws(() => parseVoiceSettings(value, '60'));
  for (const value of ['0', '301', '1.5', '-1', '+5', '01', ' 5 ', '', 'NaN', 'Infinity', undefined, 5]) assert.throws(() => parseVoiceSettings('on', value));
});
test('operation lifetime budgets capture plus overhead only for manual mode', async () => {
  const { operationLifetimeMs } = await import('../voice-review.ts');
  assert.equal(operationLifetimeMs(true, 300), 480000);
  assert.equal(operationLifetimeMs(true, 60), 240000);
  assert.equal(operationLifetimeMs(false, 300), 180000);
});
test('invalid settings disable capture rather than silently falling back', async () => {
  for (const flags of [{ 'voice-auto-send': 'false' }, { 'voice-max-seconds': '0' }, { 'voice-max-seconds': '301' }, { 'voice-max-seconds': '1.2' }]) {
    const f = await fixture({ flags, allowSend: true });
    await f.shortcuts.f6(f.ctx); await f.commands.voice('', f.ctx);
    assert.equal(f.children.length, 0); assert.equal(f.submitted.length, 0);
    assert.ok(f.notices.some(text => text.startsWith('Voice disabled:')));
  }
});
for (const mode of ['off', 'on']) test(`timeout completes normally with auto-send ${mode}`, async () => {
  const f = await fixture({ flags: { 'voice-auto-send': mode, 'voice-max-seconds': '3' }, allowSend: true });
  const c = await manual(f);
  try {
    assert.deepEqual(f.sent, [{ type: 'record', maxSeconds: 3 }]);
    c.emit('message', { type: 'processing', reason: 'timeout' });
    assert.match(f.widget()[0], /^Maximum time reached/);
    f.key('\x1b[18~');
    assert.equal(f.sent.filter(x => x.type === 'finish').length, 0, 'F7 during processing is inert');
    finish(c);
    assert.deepEqual(f.writes, mode === 'off' ? ['ciao'] : []);
    assert.equal(f.submitted.length, mode === 'on' ? 1 : 0);
    assert.deepEqual(f.widget(), mode === 'off' ? ['Voice draft ready — the response will be read (Esc: text only)'] : undefined);
  } finally { c.emit('close', 1, null); }
});
test('manual default remains draft-only and legacy command ignores auto-send option', async () => {
  const f = await fixture({ allowSend: true }); const c = await manual(f);
  f.key('\x1b[18~'); finish(c);
  assert.deepEqual(f.writes, ['ciao']); assert.deepEqual(f.submitted, []);
  const legacy = await fixture({ flags: { 'voice-auto-send': 'on', 'voice-max-seconds': '1' }, allowSend: true });
  const d = await approve(legacy); finish(d);
  assert.deepEqual(legacy.sent, [{ type: 'record' }]);
  assert.deepEqual(legacy.writes, ['ciao']); assert.deepEqual(legacy.submitted, []);
});
for (const conflict of ['busy', 'draft', 'pending', 'session', 'leaf', 'cancel', 'exit', 'signal', 'silence', 'invalid']) test(`auto-send refuses ${conflict}`, async () => {
  const f = await fixture({ flags: { 'voice-auto-send': 'on' }, allowSend: true }); const c = await manual(f);
  f.key('\x1b[18~'); c.emit('message', { type: 'processing', reason: 'manual' });
  if (conflict === 'silence') c.emit('message', { type: 'no-speech' });
  else result(c, conflict === 'invalid' ? ' /unsafe' : 'hello');
  assert.deepEqual(f.submitted, [], 'no submission before child close');
  if (conflict === 'busy') f.setIdle(false);
  if (conflict === 'draft') f.setDraft('testo utente');
  if (conflict === 'pending') f.setPending(true);
  if (conflict === 'session') f.setSession('another');
  if (conflict === 'leaf') f.setLeaf('another');
  if (conflict === 'cancel') f.key('\x1b');
  c.emit('close', conflict === 'exit' ? 1 : 0, conflict === 'signal' ? 'SIGTERM' : null);
  assert.deepEqual(f.submitted, []); assert.deepEqual(f.writes, []);
});
test('processing message must match a supported completion reason and phase', async () => {
  for (const message of [{ type: 'processing', reason: 'manual' }, { type: 'processing', reason: 'bogus' }, { type: 'processing', reason: 'timeout', extra: 1 }]) {
    const f = await fixture({ flags: { 'voice-auto-send': 'on' }, allowSend: true }); const c = await manual(f);
    c.emit('message', message); finish(c);
    assert.equal(c.killed, true); assert.deepEqual(f.submitted, []); assert.deepEqual(f.writes, []);
  }
});
test('synchronous submit failure does not retry or manufacture a draft', async () => {
  const f = await fixture({ flags: { 'voice-auto-send': 'on' }, allowSend: true, onSubmit: () => { throw Error('send failure'); } });
  const c = await manual(f); f.key('\x1b[18~'); finish(c);
  assert.equal(f.submitted.length, 1); assert.deepEqual(f.writes, []);
  assert.ok(f.notices.some(text => text.startsWith('Automatic submission request failed')));
});
for (const phase of ['recording', 'finishing', 'processing', 'result']) test(`cue warning is non-fatal in ${phase} and never replaces the operation state`, async () => {
  const f = await fixture(); const c = await manual(f);
  try {
    if (phase !== 'recording') f.key('\x1b[18~');
    if (phase === 'processing' || phase === 'result') c.emit('message', { type: 'processing', reason: 'manual' });
    if (phase === 'result') result(c, 'ciao');
    const state = f.widget();
    c.emit('message', { type: 'cue-warning' }); c.emit('message', { type: 'cue-warning' });
    assert.notEqual(c.killed, true);
    assert.deepEqual(f.widget(), state);
    assert.equal(f.notices.filter(text => text.startsWith('Audio cue unavailable')).length, phase === 'result' ? 0 : 1);
    if (phase === 'recording') f.key('\x1b[18~');
    if (phase !== 'result') finish(c); else c.emit('close', 0, null);
    assert.deepEqual(f.writes, ['ciao']);
  } finally { c.emit('close', 1, null); }
});
test('voice settings are explicit and auto-send releases the capture before submission', async () => {
  const f = await fixture({ flags: { 'voice-auto-send': 'on', 'voice-max-seconds': '12' }, allowSend: true,
    onSubmit: ({ events, ctx }) => { events.input({}, ctx); events.before_agent_start({}, ctx); } });
  assert.equal(f.flags['voice-auto-send']?.type, 'string');
  assert.equal(f.flags['voice-max-seconds']?.default, '60');
  const c = await manual(f);
  try {
    assert.deepEqual(f.sent[0], { type: 'record', maxSeconds: 12 });
    f.key('\x1b[18~'); finish(c);
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.submitted, [{ text: 'ciao', opts: { expandPromptTemplates: false } }]);
    assert.notEqual(c.killed, true, 'own send lifecycle must not cancel the closed operation');
    assert.equal(f.widget(), undefined);
  } finally { c.emit('close', 1, null); }
});
test('F6 starts manual capture directly after ready, F7 finishes after recording ACK', async () => {
  const f = await fixture();
  assert.equal(typeof f.shortcuts.f6, 'function');
  assert.equal(typeof f.shortcuts.f7, 'function');
  await f.shortcuts.f6(f.ctx);
  const c = f.children[0].child;
  try {
    assert.deepEqual(f.children[0].args.slice(1), ['--pi-ipc-manual']);
    c.emit('message', { type: 'ready' });
    assert.deepEqual(f.sent, [{ type: 'record', maxSeconds: 60 }]);
    c.emit('message', { type: 'recording' });
    f.key('\x1b[18~'); await f.shortcuts.f7(f.ctx);
    assert.deepEqual(f.sent, [{ type: 'record', maxSeconds: 60 }, { type: 'finish' }]);
    finish(c); assert.deepEqual(f.writes, ['ciao']);
  } finally { c.emit('close', 1, null); }
});
test('finish and cancellation update visible feedback before child control and wait for close', async () => {
  const f = await fixture(); const c = await manual(f);
  try {
    f.key('\x1b[18~');
    assert.deepEqual(f.widget(), ['Stop requested — closing microphone and transcribing…']);
    const stopNotice = f.timeline.findIndex(e => e[0] === 'widget' && e[1]?.[0].startsWith('Stop requested'));
    const finishControl = f.timeline.findIndex(e => e[0] === 'send' && e[1].type === 'finish');
    assert.ok(stopNotice >= 0, 'stop feedback must be present');
    assert.ok(finishControl >= 0, 'finish control must be present');
    assert.ok(stopNotice < finishControl, 'stop feedback precedes finish control');
    result(c, 'ciao');
    assert.match(f.widget()[0], /^Transcribing/);
    c.emit('close', 0, null);
    assert.deepEqual(f.widget(), ['Voice draft ready — the response will be read (Esc: text only)']); assert.deepEqual(f.writes, ['ciao']);
    f.setDraft('');
    const d = await manual(f);
    f.key('\x1b');
    assert.deepEqual(f.widget(), ['Cancellation requested — waiting for the audio process to close…']);
    const cancelNotice = f.timeline.findIndex(e => e[0] === 'widget' && e[1]?.[0].startsWith('Cancellation requested'));
    const killControl = f.timeline.findIndex(e => e[0] === 'kill');
    assert.ok(cancelNotice >= 0, 'cancellation feedback must be present');
    assert.ok(killControl >= 0, 'kill control must be present');
    assert.ok(cancelNotice < killControl, 'cancellation feedback precedes kill control');
    assert.ok(!f.notices.includes('Dictation cancelled.'));
    d.emit('message', { type: 'result', text: 'tardivo' });
    assert.match(f.widget()[0], /^Cancellation requested/);
    d.emit('close', 0, null);
    assert.equal(f.widget(), undefined); assert.ok(f.notices.includes('Dictation cancelled.'));
    assert.deepEqual(f.writes, ['ciao']);
  } finally { c.emit('close', 1, null); f.children.at(-1).child.emit('close', 1, null); }
});
const tick = () => new Promise(r => setImmediate(r));
async function ready(f) { await f.commands.voice('', f.ctx); const c = f.children[0].child; c.emit('message', { type: 'ready' }); await tick(); return c; }
async function approve(f) { const c = await ready(f); f.choose('Record'); await tick(); return c; }
function result(c, text = 'ciao') {
  if (c.manualMode && c.finishRequested && !c.processingAck) c.emit('message', { type: 'processing', reason: 'manual' });
  c.emit('message', { type: 'result', text });
}
function finish(c, text = 'ciao') { result(c, text); c.emit('close', 0, null); }
async function manual(f, ack = true) {
  // The idle F6 packet reaches the editor shortcut; active controls are consumed by the observer.
  assert.equal(f.key('\x1b[17~'), undefined);
  await f.shortcuts.f6(f.ctx);
  const c = f.children.at(-1).child;
  c.emit('message', { type: 'ready' });
  if (ack) c.emit('message', { type: 'recording' });
  return c;
}

test('widget failure does not prevent status updates or cancellation', async () => {
  const f = await fixture(); const statuses = [];
  f.ctx.ui.setWidget = () => { throw Error('inactive UI'); };
  f.ctx.ui.setStatus = (_key, text) => statuses.push(text);
  const c = await manual(f);
  try {
    f.key('\x1b');
    assert.equal(c.killed, true);
    assert.equal(statuses.at(-1), 'Cancellation requested — waiting for the audio process to close…');
  } finally { c.emit('close', 1, null); }
});
test('manual mode never selects or claims listening before recording ACK', async () => {
  const f = await fixture(); const c = await manual(f, false);
  try {
    assert.equal(f.selectCount(), 0);
    assert.ok(!f.widget()?.[0].startsWith('Listening'));
    c.emit('message', { type: 'recording' });
    assert.match(f.widget()[0], /^Listening/);
    assert.ok(!f.notices.some(x => x.startsWith('Listening')));
    assert.deepEqual(f.key('\x1b[18~'), { consume: true });
    finish(c);
    assert.deepEqual(f.writes, ['ciao']);
  } finally { c.emit('close', 1, null); }
});
for (const phase of ['warm', 'starting']) test(`F7 during ${phase} cancels without late recording`, async () => {
  const f = await fixture(); await f.shortcuts.f6(f.ctx); const c = f.children[0].child;
  if (phase === 'starting') c.emit('message', { type: 'ready' });
  assert.deepEqual(f.key('\x1b[18~'), { consume: true });
  await f.shortcuts.f7(f.ctx);
  c.emit('message', { type: 'ready' }); c.emit('message', { type: 'recording' });
  finish(c);
  assert.equal(c.killed, true);
  assert.ok(!f.notices.some(x => x.startsWith('Listening')));
  assert.deepEqual(f.writes, []);
});
test('observer precedes shortcut: repeated start/finish and late F7 callback are inert', async () => {
  const f = await fixture(); const c = await manual(f);
  try {
    assert.deepEqual(f.key('\x1b[17~'), { consume: true });
    await f.shortcuts.f6(f.ctx);
    assert.equal(f.children.length, 1);
    assert.deepEqual(f.key('\x1b[18~'), { consume: true });
    await f.shortcuts.f7(f.ctx);
    assert.deepEqual(f.key('\x1b[18~'), { consume: true });
    assert.deepEqual(f.sent, [{ type: 'record', maxSeconds: 60 }, { type: 'finish' }]);
    assert.notEqual(c.killed, true);
    c.emit('close', 1, null);
    const fresh = await manual(f);
    try {
      await f.shortcuts.f7(f.ctx);
      assert.equal(f.sent.filter(x => x.type === 'finish').length, 1, 'old editor callback must not finish new capture');
      assert.notEqual(fresh.killed, true);
    } finally { fresh.emit('close', 1, null); }
  } finally { c.emit('close', 1, null); }
});
test('recognized release/repeat controls neither start an idle operation nor finish a live one', async () => {
  const f = await fixture();
  for (const data of ['\x1b[17;1:2~', '\x1b[18;1:2~']) assert.deepEqual(f.key(data), { consume: true });
  assert.equal(f.children.length, 0);
  const c = await manual(f);
  for (const data of ['\x1b[17;1:2~', '\x1b[18;1:2~', '\x1b[17;1:3~', '\x1b[18;1:3~']) f.key(data);
  assert.deepEqual(f.sent, [{ type: 'record', maxSeconds: 60 }]);
  assert.notEqual(c.killed, true);
  f.key('\x1b[18~'); finish(c);
});
for (const input of ['x', '\x1b', '\x1b[200~\x1b[18~\x1b[201~', '\x1b[18~x']) test(`ordinary or pasted input invalidates manual capture ${JSON.stringify(input)}`, async () => {
  const f = await fixture(); const c = await manual(f);
  assert.equal(f.key(input), undefined, 'ordinary input must remain available to the editor');
  f.setDraft('testo utente'); finish(c);
  assert.equal(c.killed, true);
  assert.deepEqual(f.writes, []);
});
for (const name of ['session_before_switch', 'session_before_fork', 'session_before_tree', 'session_shutdown', 'input', 'before_agent_start', 'user_bash']) test(`manual ${name} invalidates`, async () => {
  const f = await fixture(); const c = await manual(f);
  await f.events[name]({}, f.ctx); finish(c);
  assert.deepEqual(f.writes, []);
});
test('manual result before graceful finish fails closed', async () => {
  const f = await fixture(); const c = await manual(f); finish(c);
  assert.equal(c.killed, true); assert.deepEqual(f.writes, []);
});
test('manual finish still requires successful child close and unchanged empty draft', async () => {
  for (const conflict of ['exit', 'draft', 'pending', 'branch']) {
    const f = await fixture(); const c = await manual(f); f.key('\x1b[18~');
    result(c, 'hello');
    assert.deepEqual(f.writes, []);
    if (conflict === 'draft') f.setDraft('user');
    if (conflict === 'pending') f.setPending(true);
    if (conflict === 'branch') f.setLeaf('other');
    c.emit('close', conflict === 'exit' ? 1 : 0, null);
    assert.deepEqual(f.writes, []);
  }
});

test('gates record and inserts only on successful close; no send', async () => { const f = await fixture(); const c = await ready(f); assert.equal(f.sent.length, 0); f.choose('Record'); await tick(); assert.deepEqual(f.sent, [{ type: 'record' }]); c.emit('message', { type: 'result', text: 'ciao' }); assert.deepEqual(f.writes, []); c.emit('close', 0, null); assert.deepEqual(f.writes, ['ciao']); });
test('release of the confirmation key does not cancel live capture', async () => {
  const f = await fixture(); const c = await approve(f);
  try {
    assert.equal(f.key('\x1b[13;1:3u'), undefined);
    assert.notEqual(c.killed, true);
    finish(c);
    assert.deepEqual(f.writes, ['ciao']);
  } finally { c.emit('close', 1, null); }
});
test('cancel default and invalid confirmation never record', async () => { for (const value of ['Cancel', undefined, 'yes']) { const f = await fixture(); const c = await ready(f); f.choose(value); await tick(); assert.equal(f.sent.length, 0); assert.equal(c.killed, true); c.emit('close', 1, null); } });
test('busy, pending and nonempty draft reject start', async () => { for (const action of [f => f.setIdle(false), f => f.setPending(true), f => f.setDraft(' ')]) { const f = await fixture(); action(f); await f.commands.voice('', f.ctx); assert.equal(f.children.length, 0); } });
test('only one child until close after cancel', async () => { const f = await fixture(); const c = await ready(f); await f.commands.voice('cancel', f.ctx); await f.commands.voice('', f.ctx); assert.equal(f.children.length, 1); c.emit('close', 1, null); await f.commands.voice('', f.ctx); assert.equal(f.children.length, 2); f.children[1].child.emit('close', 1, null); });
for (const name of ['session_before_switch', 'session_before_fork', 'session_before_tree', 'session_shutdown', 'input', 'before_agent_start', 'user_bash']) test(`${name} invalidates`, async () => { const f = await fixture(); const c = await approve(f); await f.events[name]({}, f.ctx); finish(c); assert.deepEqual(f.writes, []); });
for (const [name, action] of [['draft', f => f.setDraft('user')], ['busy', f => f.setIdle(false)], ['pending', f => f.setPending(true)], ['session', f => f.setSession('x')], ['leaf', f => f.setLeaf('x')], ['terminal input', f => f.key()]]) test(`${name} conflict discards`, async () => { const f = await fixture(); const c = await approve(f); action(f); finish(c); assert.deepEqual(f.writes, []); });
for (const text of ['', ' ', '/foo', ' !foo', 'hello\nthere', '\u0000', 'x'.repeat(4097)]) test(`reject unsafe transcript ${JSON.stringify(text.slice(0,20))}`, async () => { const f = await fixture(); const c = await approve(f); finish(c, text); assert.deepEqual(f.writes, []); });
test('no speech and failing close discard', async () => { for (const failure of [false, true]) { const f = await fixture(); const c = await approve(f); c.emit('message', failure ? { type: 'result', text: 'hello' } : { type: 'no-speech' }); c.emit('close', failure ? 1 : 0, null); assert.deepEqual(f.writes, []); assert.equal(f.widget(), undefined); } });
test('replacement runtime cannot spawn before old child closes', async () => { const old = await fixture(); const c = await approve(old); await old.events.session_shutdown({}, old.ctx); const fresh = await fixture(); await fresh.commands.voice('', fresh.ctx); assert.equal(fresh.children.length, 0); c.emit('close', 1, null); await fresh.commands.voice('', fresh.ctx); assert.equal(fresh.children.length, 1); fresh.children[0].child.emit('close', 1, null); });
test('late send failure cannot cancel a subsequent trial', async () => {
  const f = await fixture();
  const old = await ready(f);
  let callback;
  old.send = (_message, cb) => { callback = cb; };
  f.choose('Record'); await tick();
  assert.equal(typeof callback, 'function');
  old.emit('close', 1, null);
  await f.commands.voice('', f.ctx);
  const current = f.children[1].child;
  try {
    callback(new Error('late send failure'));
    assert.notEqual(current.killed, true);
    current.emit('message', { type: 'ready' }); await tick();
    f.choose('Record'); await tick();
    finish(current, 'nuova bozza');
    assert.deepEqual(f.writes, ['nuova bozza']);
  } finally { current.emit('close', 1, null); }
});
test('child error and premature disconnect invalidate', async () => { for (const event of ['error', 'disconnect']) { const f = await fixture(); const c = await approve(f); c.emit(event, new Error('failed')); finish(c); assert.deepEqual(f.writes, []); } });
test('internal flag rejects invocation without IPC before warming', () => { const r = spawnSync(process.execPath, [path.join(__dirname, '../spike/stt-mic.mjs'), '--pi-ipc'], { encoding: 'utf8', timeout: 5000 }); assert.equal(r.status, 1); assert.equal(r.stdout, ''); assert.match(r.stderr, /Trial failed/); });
test('manual internal flag rejects invocation without IPC before warming', () => {
  const r = spawnSync(process.execPath, [path.join(__dirname, '../spike/stt-mic.mjs'), '--pi-ipc-manual'], { encoding: 'utf8', timeout: 5000 });
  assert.equal(r.status, 1); assert.equal(r.stdout, '');
});
test('cancellation dismisses pending selector and late approval cannot record', async () => { const f = await fixture(); const c = await ready(f); await f.events.session_before_tree({}, f.ctx); f.choose('Record'); await tick(); assert.equal(f.sent.length, 0); c.emit('close', 0, null); assert.deepEqual(f.writes, []); });
test('duplicate and out of order IPC fail closed', async () => { for (const messages of [[{ type: 'result', text: 'x' }], [{ type: 'ready' }, { type: 'ready' }]]) { const f = await fixture(); await f.commands.voice('', f.ctx); const c = f.children[0].child; for (const m of messages) c.emit('message', m); await tick(); assert.ok(c.killed); c.emit('close', 0, null); assert.deepEqual(f.writes, []); } });
test('spawn uses fixed node without inherited injection or stdio', async () => { const f = await fixture(); await f.commands.voice('', f.ctx); const { child, exe, args, opts } = f.children[0]; assert.equal(exe, process.execPath); assert.ok(args[0].endsWith('stt-mic.mjs')); assert.deepEqual(args.slice(1), ['--pi-ipc']); assert.equal(opts.shell, false); assert.deepEqual(opts.stdio, ['ignore','ignore','ignore','ipc']); assert.equal(opts.env.NODE_OPTIONS, undefined); assert.equal(opts.env.TRANSCRIBE_LIBRARY, undefined); child.emit('close', 1, null); });
