const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

async function fixture({ file, initial, flags = {}, decisions = [], confirm = async () => { throw Error('unexpected confirmation'); }, setupEngine } = {}) {
  const { install } = await import(process.env.PI_VOICE_TEST_ENTRY || '../voice-review.ts');
  const { createVoiceSettingsStore } = await import('../spike/voice-settings.mjs');
  const dir = file ? null : fs.mkdtempSync(path.join(os.tmpdir(), 'voice-settings-integration-'));
  const store = createVoiceSettingsStore({ file: file || path.join(dir, 'voice-bridge.json') });
  if (initial) store.update(initial);
  const events = {}, commands = {}, shortcuts = {}, flagSpecs = {}, children = [], notices = [], menus = [], controls = [], spoken = [], sent = [], drafts = [];
  let session = 'session', branch = [], terminal;
  const bus = new EventEmitter();
  const eventBus = { on: (name, callback) => { bus.on(name, callback); return () => bus.off(name, callback); }, emit: (...args) => bus.emit(...args) };
  const pi = { events: eventBus, registerFlag: (key, spec) => flagSpecs[key] = spec,
    getFlag: key => Object.hasOwn(flags, key) ? flags[key] : flagSpecs[key].default,
    on: (key, callback) => events[key] = callback,
    registerCommand: (key, spec) => commands[key] = spec.handler,
    registerShortcut: (key, spec) => shortcuts[key] = spec.handler,
    sendUserMessage: (...args) => sent.push(args) };
  const ctx = { mode: 'tui', hasUI: true, isIdle: () => true, hasPendingMessages: () => false,
    sessionManager: { getSessionId: () => session, getLeafId: () => branch.at(-1)?.id || 'root', getBranch: () => branch },
    ui: { getEditorText: () => '', setEditorText: text => drafts.push(text), setWidget() {}, setStatus() {}, notify: (...args) => notices.push(args),
      onTerminalInput: callback => { terminal = callback; return () => terminal = undefined; },
      select: async (title, options) => { menus.push({ title, options }); let decision = decisions.shift(); if (typeof decision === 'function') decision = await decision({ title, options, shortcuts, ctx }); if (decision === undefined) return undefined; const selected = options.find(x => x === decision || x.startsWith(decision + ' |')); assert.ok(selected, `Missing option ${decision} in ${title}: ${options.join(', ')}`); return selected; },
      input: async () => decisions.shift(), confirm } };
  const speech = { start() { throw Error('unexpected legacy playback'); },
    startSegments(segments, options) { spoken.push(segments); const closed = Promise.resolve().then(() => { segments.forEach((_, i) => options.onProgress(i + 1)); return { ok: true, completedSegments: segments.length }; }); return { closed, stop: async () => true }; },
    busy: () => false, stop: async () => true, whenIdle: async () => true };
  install(pi, { settingsStore: store, speech, ...(setupEngine ? { setupEngine } : {}), spawn: (exe, args, options) => {
    const child = new EventEmitter(); child.connected = true; child.kill = () => true; child.send = message => child.packets.push(message); child.packets = []; children.push({ child, exe, args, options }); return child;
  }, createControlReceiver: async options => { controls.push(options); return { close: async () => {} }; } });
  await events.session_start({}, ctx);
  await new Promise(resolve => setImmediate(resolve));
  return { store, events, commands, shortcuts, ctx, children, notices, menus, controls, spoken, sent, drafts, decisions,
    setSession: value => session = value,
    final: async text => { const message = { role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop', timestamp: Date.now() }; branch.push({ type: 'message', id: 'final-' + branch.length, message }); events.agent_end({ type: 'agent_end', messages: [message] }, ctx); await new Promise(resolve => setImmediate(resolve)); },
    close: async () => { for (const c of children) c.child.emit('close', 1, null); await events.session_shutdown({}, ctx); if (dir) fs.rmSync(dir, { recursive: true, force: true }); } };
}

test('UI save survives cold instance and persisted false defeats raw --voice-reader on and legacy flags', async () => {
  const f = await fixture({ flags: { 'voice-auto-send': 'on', 'voice-reader': 'on', 'voice-orchestrator-reader': 'on' }, decisions: ['Spoken replies', 'Read other assistant replies', 'OFF', 'Back', 'Review and save', 'Save changes'] });
  try {
    await f.commands['voice-settings']('', f.ctx);
    assert.deepEqual(f.store.read(), { finalReaderEnabled: false });
    assert.ok(f.notices.some(([text]) => /Preference reload required: Read other assistant replies\.(?:\s|$)/.test(text)));
    const cold = await fixture({ file: f.store.file, flags: { 'voice-reader': 'on', 'voice-orchestrator-reader': 'on' } });
    try { await cold.final('Not read'); assert.equal(cold.spoken.length, 0); }
    finally { await cold.close(); }
  } finally { await f.close(); }
});

test('new UI reader permission stays inactive until a process selected with raw --voice-reader on starts; saved ON alone never reads', async () => {
  const f = await fixture({ decisions: ['Spoken replies', 'Read other assistant replies', 'ON', 'Back', 'Review and save', 'Save changes'] });
  try {
    await f.final('old final');
    await f.commands['voice-settings']('', f.ctx);
    assert.deepEqual(f.store.read(), { finalReaderEnabled: true });
    await f.final('still legacy mode');
    assert.equal(f.spoken.length, 0);
    const unselected = await fixture({ file: f.store.file });
    try { await unselected.final('permission without selection'); assert.equal(unselected.spoken.length, 0); await unselected.events.session_start({}, unselected.ctx); await unselected.final('reload cannot select'); assert.equal(unselected.spoken.length, 0); }
    finally { await unselected.close(); }
    const cold = await fixture({ file: f.store.file, flags: { 'voice-reader': 'on' } });
    try { assert.equal(cold.spoken.length, 0); await cold.final('future final'); assert.deepEqual(cold.spoken, [['future final']]); }
    finally { await cold.close(); }
  } finally { await f.close(); }
});

test('removing a saved reader OFF previews raw startup ON without enabling or saving it on cancel', async () => {
  const f = await fixture({ initial: { finalReaderEnabled: false }, flags: { 'voice-reader': 'on' }, decisions: [
    'Spoken replies', 'Read other assistant replies', 'Use startup value', 'Back', 'Review and save', 'Back', 'Cancel',
  ] });
  try {
    await f.commands['voice-settings']('', f.ctx);
    const review = f.menus.find(menu => menu.title.startsWith('Review '));
    assert.match(review.options[0], /OFF -> Startup: ON/);
    assert.match(review.title, /--voice-reader on/);
    assert.deepEqual(f.store.read(), { finalReaderEnabled: false });
    await f.final('A preview must not enable the reader');
    assert.deepEqual(f.spoken, []);
    assert.deepEqual(f.children, []);
  } finally { await f.close(); }
});

test('TTS gate is independent from the saved reader choice; legacy reader keys and flags never activate it', async () => {
  for (const options of [{ initial: { finalReaderEnabled: true, ttsEnabled: false } },
    { initial: { readerEnabled: true, orchestratorEnabled: true, ttsEnabled: true }, flags: { 'voice-orchestrator-reader': 'on', 'voice-orchestrator': 'on' } }]) {
    const f = await fixture(options);
    try { await f.final('not spoken'); assert.equal(f.spoken.length, 0); assert.equal(f.children.length, 0); }
    finally { await f.close(); }
  }
});

test('TTS permission is independent of reader selection and permission: raw --voice-reader on with effective reader true and TTS off speaks nothing, paired TTS on speaks the final once', async () => {
  const reader = { 'voice-reader': 'on' };
  const cases = [
    [{ initial: { finalReaderEnabled: true, ttsEnabled: false }, flags: reader }, 0, 'saved reader permission ON + raw selection + saved TTS off'],
    [{ initial: { ttsEnabled: false }, flags: reader }, 0, 'raw selection supplies reader permission; saved TTS off'],
    [{ initial: { finalReaderEnabled: true, ttsEnabled: false }, flags: { ...reader, 'voice-tts': 'on' } }, 0, 'saved TTS off also wins against raw --voice-tts on'],
    [{ flags: { ...reader, 'voice-tts': 'off' } }, 0, 'raw selection with --voice-tts off'],
    [{ initial: { finalReaderEnabled: true, ttsEnabled: true }, flags: reader }, 1, 'paired TTS on: eligible final is spoken once'],
    [{ initial: { finalReaderEnabled: true }, flags: { ...reader, 'voice-tts': 'on' } }, 1, 'paired raw TTS on'],
    [{ initial: { finalReaderEnabled: true, ttsEnabled: true }, flags: {} }, 0, 'TTS on without raw selection still never reads'],
    [{ initial: { finalReaderEnabled: false, ttsEnabled: true }, flags: reader }, 0, 'saved reader OFF wins with TTS on'],
    [{ initial: { readerEnabled: true, orchestratorEnabled: true, ttsEnabled: true }, flags: { 'voice-orchestrator-reader': 'on', 'voice-orchestrator': 'on' } }, 0, 'legacy keys/flags never select'],
  ];
  for (const [options, expected, why] of cases) {
    const f = await fixture(options);
    try {
      await f.final('final text'); await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(f.spoken, expected ? [['final text']] : [], why); assert.equal(f.children.length, 0, why);
    } finally { await f.close(); }
  }
});

test('reading needs no persona ownership: raw --voice-reader on selects the process, saved ON alone does not', async () => {
  for (const [options, reads] of [[{ initial: { finalReaderEnabled: true } }, false], [{ flags: { 'voice-reader': 'on' } }, true], [{ initial: { finalReaderEnabled: true }, flags: { 'voice-reader': 'on' } }, true], [{ initial: { finalReaderEnabled: false }, flags: { 'voice-reader': 'on' } }, false]]) {
    const f = await fixture(options);
    try { await f.final('spoken'); assert.deepEqual(f.spoken, reads ? [['spoken']] : []); }
    finally { await f.close(); }
  }
});

test('STT false blocks local command and F6 and prevents remote receiver binding', async () => {
  const f = await fixture({ initial: { sttEnabled: false, remoteControlEnabled: true }, flags: { 'voice-control': 'on' } });
  try { await f.shortcuts.f6(f.ctx); await f.commands.voice('', f.ctx); assert.equal(f.children.length, 0); assert.equal(f.controls.length, 0); }
  finally { await f.close(); }
});

test('remote receiver needs effective permission and raw --voice-control on; legacy keys and flag never bind', async () => {
  const cases = [
    [{ initial: { remoteControlEnabled: true } }, 0, 'saved ON alone does not select this process'],
    [{ initial: { remoteControlEnabled: false }, flags: { 'voice-control': 'on' } }, 0, 'saved OFF overrides CLI'],
    [{ initial: { orchestratorEnabled: true, readerEnabled: true }, flags: { 'voice-orchestrator': 'on' } }, 0, 'legacy key and flag are inert'],
    [{ initial: { orchestratorEnabled: false }, flags: { 'voice-control': 'on' } }, 1, 'legacy saved false does not override raw CLI permission and selection'],
    [{ flags: { 'voice-control': 'on' } }, 1, 'raw CLI on supplies permission and selection'],
    [{ initial: { remoteControlEnabled: true }, flags: { 'voice-control': 'on' } }, 1, 'saved ON plus raw CLI on binds'],
  ];
  for (const [options, expected, why] of cases) {
    const f = await fixture(options);
    try { assert.equal(f.controls.length, expected, why); }
    finally { await f.close(); }
  }
});

test('scalar UI choices apply to next capture, keep mode pending and block settings during capture', async () => {
  const f = await fixture({ decisions: ['Voice input', 'Send dictated messages automatically', 'ON', 'Recording time limit', 'Edit value', '3', 'Back', 'Review and save', 'Save changes'] });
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
    const c = f.children[0].child;
    for (const m of [{ type: 'recording' }, { type: 'processing', reason: 'timeout' }, { type: 'result', text: 'reviewed on' }]) c.emit('message', m);
    c.emit('close', 0, null); await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.sent.length, 1, 'explicitly reviewed ON applies to the next capture');
  } finally { await f.close(); }
});

for (const concurrent of [true, false]) test(`unreviewed concurrent autoSend ${concurrent} waits for reload after settings save`, async () => {
  let f;
  f = await fixture({ initial: { autoSend: !concurrent }, decisions: ['Voice input', 'Recording time limit', 'Edit value', '30', 'Back', 'Review and save', () => { f.store.update({ autoSend: concurrent }); return 'Save changes'; }] });
  try {
    await f.commands['voice-settings']('', f.ctx);
    assert.deepEqual(f.store.read(), { autoSend: concurrent, maxSeconds: 30 });
    await f.shortcuts.f6(f.ctx); const c = f.children.at(-1).child;
    for (const m of [{ type: 'ready' }, { type: 'recording' }, { type: 'processing', reason: 'timeout' }, { type: 'result', text: 'hello world' }]) c.emit('message', m);
    c.emit('close', 0, null); await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.sent.length, concurrent ? 0 : 1, 'capture uses reviewed active preference, not concurrent disk edit');
    assert.ok(f.notices.some(([message]) => /Preference reload required: Send dictated messages automatically\./.test(message)));
  } finally { await f.close(); }
});

for (const concurrent of [{ autoSend: true }, { autoSend: false }, { maxSeconds: 30 }]) test(`wizard disjoint concurrent ${JSON.stringify(concurrent)} waits for reload`, async () => {
  let f, approvals = 0;
  const initial = { autoSend: concurrent.autoSend === false, maxSeconds: 60 };
  f = await fixture({ initial, confirm: async () => { approvals++; f.store.update(concurrent); return true; },
    setupEngine: { validateVoiceSetup: async () => ({ ok: true, errors: [], notes: [] }) },
    decisions: ['STT', 'Existing reference', '', '', 'Keep current', ({ title }) => {
      const pages = /^Review setup plan — 1\/(\d+)/.exec(title);
      assert.ok(pages, 'the actual wizard reaches its review pages');
      f.decisions.push(...Array(Number(pages[1]) - 1).fill('Continue'));
      return 'Continue';
    }] });
  try {
    await f.commands['voice-bridge']('config', f.ctx);
    assert.equal(f.decisions.length, 0, 'all actual review pages were exercised');
    assert.equal(approvals, 1);
    assert.ok(f.notices.some(([text]) => text.startsWith(`Saved to ${f.store.file};`)), 'the wizard completed its save, not merely the concurrent writer');
    assert.deepEqual(f.store.read(), { ...initial, ...concurrent, sttEnabled: true, ttsEnabled: false });
    await f.shortcuts.f6(f.ctx); const c = f.children.at(-1).child;
    c.emit('message', { type: 'ready' });
    assert.deepEqual(c.packets, [{ type: 'record', maxSeconds: 60 }], 'wizard must not activate unreviewed time limit');
    for (const m of [{ type: 'recording' }, { type: 'processing', reason: 'timeout' }, { type: 'result', text: 'hello world' }]) c.emit('message', m);
    c.emit('close', 0, null); await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.sent.length, initial.autoSend ? 1 : 0, 'wizard must not activate unreviewed autoSend');
  } finally { await f.close(); }
});

test('settings save does not activate concurrent unreviewed maxSeconds', async () => {
  let f;
  f = await fixture({ initial: { autoSend: false, maxSeconds: 60 }, decisions: ['Voice input', 'Send dictated messages automatically', 'ON', 'Back', 'Review and save', () => { f.store.update({ maxSeconds: 30 }); return 'Save changes'; }] });
  try {
    await f.commands['voice-settings']('', f.ctx);
    assert.deepEqual(f.store.read(), { autoSend: true, maxSeconds: 30 });
    assert.ok(f.notices.some(([text]) => text.startsWith(`Saved to ${f.store.file}. Changed:`)));
    await f.shortcuts.f6(f.ctx); const c = f.children.at(-1).child;
    c.emit('message', { type: 'ready' });
    assert.deepEqual(c.packets, [{ type: 'record', maxSeconds: 60 }], 'unreviewed time limit remains inactive');
    for (const m of [{ type: 'recording' }, { type: 'processing', reason: 'timeout' }, { type: 'result', text: 'hello world' }]) c.emit('message', m);
    c.emit('close', 0, null); await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.sent.length, 1, 'reviewed autoSend ON activates');
  } finally { await f.close(); }
});

for (const key of ['autoSend', 'maxSeconds']) test(`explicitly reselecting saved inactive ${key} activates it on next capture`, async () => {
  const f = await fixture({ initial: { autoSend: false, maxSeconds: 60 } });
  try {
    f.store.update(key === 'autoSend' ? { autoSend: true } : { maxSeconds: 30 });
    const capture = async () => {
      await f.shortcuts.f6(f.ctx); const c = f.children.at(-1).child;
      c.emit('message', { type: 'ready' });
      const packets = [...c.packets];
      for (const m of [{ type: 'recording' }, { type: 'processing', reason: 'timeout' }, { type: 'result', text: 'hello world' }]) c.emit('message', m);
      c.emit('close', 0, null); await new Promise(resolve => setImmediate(resolve));
      return packets;
    };
    assert.deepEqual(await capture(), [{ type: 'record', maxSeconds: 60 }]);
    assert.equal(f.sent.length, 0, 'disk edit alone must not activate');
    f.decisions.push(...(key === 'autoSend'
      ? ['Voice input', 'Send dictated messages automatically', 'ON']
      : ['Voice input', 'Recording time limit', 'Edit value', '30']), 'Back', 'Review and save', 'Save changes');
    await f.commands['voice-settings']('', f.ctx);
    assert.equal(f.decisions.length, 0, 'review and save navigation completed');
    assert.ok(f.notices.some(([text]) => text.startsWith(`Saved to ${f.store.file}. Changed:`)), 'explicit selection was saved');
    assert.deepEqual(f.store.read(), { autoSend: key === 'autoSend', maxSeconds: key === 'maxSeconds' ? 30 : 60 });
    assert.deepEqual(await capture(), [{ type: 'record', maxSeconds: key === 'maxSeconds' ? 30 : 60 }]);
    assert.equal(f.sent.length, key === 'autoSend' ? 1 : 0, 'only explicitly saved choice activates');
  } finally { await f.close(); }
});

test('settings dialog cannot start capture and cancel writes no file', async () => {
  const f = await fixture({ decisions: [({ shortcuts, ctx }) => { shortcuts.f6(ctx); return 'Cancel'; }] });
  try { await f.commands['voice-settings']('', f.ctx); assert.equal(f.children.length, 0); assert.equal(fs.existsSync(f.store.file), false); }
  finally { await f.close(); }
});

test('settings presentation projects loaded runtime paths and full draft cold defaults', async () => {
  const { runtimeConfig } = await import('../spike/runtime-config.mjs');
  const { resolveVoiceSettings, buildVoiceRuntimeEnv } = await import('../spike/voice-settings.mjs');
  const before = process.env.PI_VOICE_STT_RUNTIME, beforePython = process.env.PI_VOICE_PYTHON, later = path.resolve('later-runtime');
  const kokoro = path.resolve('draft-kokoro'), python = path.resolve('saved-python.exe');
  let f;
  try {
    delete process.env.PI_VOICE_STT_RUNTIME;
    delete process.env.PI_VOICE_PYTHON;
    const loadedEnv = { ...process.env };
    const active = runtimeConfig(buildVoiceRuntimeEnv(resolveVoiceSettings({ stored: { python }, env: loadedEnv }), loadedEnv));
    f = await fixture({ initial: { python }, decisions: ['Advanced backends', 'Speech-to-text (STT)', 'STT runtime folder', 'Back', 'STT models folder', 'Back', 'Back', 'Text-to-speech (TTS)', 'Kokoro folder', 'Edit value', kokoro, 'Python executable', 'Use startup value', 'Python executable', 'Back', 'Back', 'Remote control', 'Remote-control executable', 'Back', 'Back', 'Back', 'Cancel'] });
    process.env.PI_VOICE_STT_RUNTIME = later;
    await f.commands['voice-settings']('', f.ctx);
    const title = name => f.menus.filter(m => m.title.startsWith(name + '\n')).at(-1).title;
    const cold = runtimeConfig(buildVoiceRuntimeEnv(resolveVoiceSettings({ stored: { kokoroDir: kokoro }, env: process.env }), process.env));
    assert.ok(title('STT runtime folder').includes(`In use now: ${JSON.stringify(active.runtime)}`));
    assert.ok(title('STT runtime folder').includes(`Startup: ${JSON.stringify(later)}`), 'preview uses the current environment independently');
    assert.ok(title('STT models folder').includes(`In use now: ${JSON.stringify(active.models)}`));
    assert.ok(title('Kokoro folder').includes(`In use now: ${JSON.stringify(active.kokoro)}`));
    assert.equal(cold.python, path.join(kokoro, 'venv-py313/Scripts/python.exe'));
    assert.ok(title('Python executable').includes(`Startup: ${JSON.stringify(cold.python)}`));
    assert.ok(title('Remote-control executable').includes(`In use now: ${JSON.stringify(active.controlHost)}`));
    assert.deepEqual(f.store.read(), { python });
  } finally { try { if (f) await f.close(); } finally {
    if (before === undefined) delete process.env.PI_VOICE_STT_RUNTIME; else process.env.PI_VOICE_STT_RUNTIME = before;
    if (beforePython === undefined) delete process.env.PI_VOICE_PYTHON; else process.env.PI_VOICE_PYTHON = beforePython;
  } }
});

test('settings invalid runtime preview is unavailable without exposing invalid value', async () => {
  const old = process.env.PI_VOICE_STT_RUNTIME;
  let f;
  try {
    f = await fixture({ initial: { python: path.resolve('python.exe') }, decisions: [() => { process.env.PI_VOICE_STT_RUNTIME = 'PRIVATE_INVALID'; return 'Advanced backends'; }, 'Text-to-speech (TTS)', 'Python executable', 'Back', 'Back', 'Back', 'Cancel'] });
    await f.commands['voice-settings']('', f.ctx);
    const title = f.menus.find(m => m.title.startsWith('Python executable\n')).title;
    assert.match(title, /Startup: unavailable/); assert.doesNotMatch(title, /PRIVATE_INVALID/);
  } finally { try { if (f) await f.close(); } finally { if (old === undefined) delete process.env.PI_VOICE_STT_RUNTIME; else process.env.PI_VOICE_STT_RUNTIME = old; } }
});

test('stored paths apply to sanitized capture and control without leaking secrets', async () => {
  const runtime = path.resolve('settings-runtime'), models = path.resolve('settings-models'), host = path.resolve('settings-control.exe');
  const f = await fixture({ initial: { sttRuntime: runtime, sttModels: models, controlHost: host, remoteControlEnabled: true }, flags: { 'voice-control': 'on' } });
  try {
    assert.equal(f.controls[0].executablePath, host);
    await f.shortcuts.f6(f.ctx);
    const env = f.children[0].options.env;
    assert.equal(env.PI_VOICE_STT_RUNTIME, runtime); assert.equal(env.PI_VOICE_STT_MODELS, models);
    assert.equal(env.PI_VOICE_CONTROL_HOST, undefined); assert.equal(env.PI_VOICE_PYTHON, undefined);
  } finally { await f.close(); }
});

test('backend JSON values compare by content when reporting pending reload', async () => {
  const f = await fixture({initial:{sttOptions:{language:'en'},ttsCommand:process.execPath,ttsArgs:['adapter.mjs'],ttsOptions:{voice:'alternative',language:'ja'}},decisions:['Voice input','Send dictated messages automatically','ON','Back','Review and save','Save changes']});
  try {
    await f.commands['voice-settings']('',f.ctx);
    assert.ok(f.notices.some(([text])=>text.includes('No reload required')));
    assert.equal(f.notices.some(([text])=>text.includes('Preference reload required')),false);
    f.notices.length=0; f.decisions.push('Advanced backends','Speech-to-text (STT)','STT options','Edit value','{"language":"fr"}','Back','Back','Review and save','Save changes');
    await f.commands['voice-settings']('',f.ctx);
    assert.ok(f.notices.some(([text])=>/Preference reload required: STT options\.(?:\s|$)/.test(text)));
  } finally {await f.close();}
});

test('advanced menu same-key conflict preserves winner and draft; explicit reopen/reapply succeeds', async () => {
  let f, afterConflict;
  f = await fixture({ initial: { maxSeconds: 60 }, decisions: ['Voice input', 'Recording time limit', 'Edit value', '30', 'Back', 'Review and save', async () => {
    const { createVoiceSettingsStore } = await import('../spike/voice-settings.mjs');
    createVoiceSettingsStore({ file: f.store.file }).update({ maxSeconds: 90 });
    return 'Save changes';
  }, 'Back', 'Voice input', 'Recording time limit', ({ title }) => { afterConflict = title; return 'Back'; }, 'Back', 'Cancel'] });
  try {
    await f.commands['voice-settings']('', f.ctx);
    assert.equal(f.store.read().maxSeconds, 90, 'A stale menu must not overwrite the competing winner');
    assert.match(afterConflict, /In use now: 60 s/);
    assert.match(afterConflict, /Saved preference: 60 s/);
    assert.match(afterConflict, /Unsaved change: 30 s/);
    assert.ok(f.notices.some(([message]) => /Save failed:.*changed.*Draft retained.*Close and reopen.*reapply/i.test(message)));
    assert.equal(f.notices.some(([message]) => message.startsWith('Saved to ')), false);
    await f.shortcuts.f6(f.ctx); f.children.at(-1).child.emit('message', { type: 'ready' });
    assert.deepEqual(f.children.at(-1).child.packets, [{ type: 'record', maxSeconds: 60 }], 'Neither stale draft nor external preferences were activated');
    f.children.at(-1).child.emit('close', 1, null);
    f.decisions.push('Voice input', 'Recording time limit', 'Edit value', '30', 'Back', 'Review and save', 'Save changes');
    await f.commands['voice-settings']('', f.ctx);
    assert.equal(f.store.read().maxSeconds, 30, 'Reopening loads the winner before explicit reapplication');
    assert.ok(f.notices.some(([message]) => message.startsWith('Saved to ') && message.includes('No reload required')));
  } finally { await f.close(); }
});

test('advanced menu preserves disjoint concurrent edit and reports only the actual pending mode', async () => {
  let f;
  f = await fixture({ initial: { maxSeconds: 60, finalReaderEnabled: false }, decisions: ['Voice input', 'Recording time limit', 'Edit value', '30', 'Back', 'Review and save', async () => {
    const { createVoiceSettingsStore } = await import('../spike/voice-settings.mjs');
    createVoiceSettingsStore({ file: f.store.file }).update({ finalReaderEnabled: true });
    return 'Save changes';
  }] });
  try {
    await f.commands['voice-settings']('', f.ctx);
    assert.deepEqual(f.store.read(), { maxSeconds: 30, finalReaderEnabled: true });
    assert.ok(f.notices.some(([message]) => /Preference reload required: Read other assistant replies\.(?:\s|$)/.test(message)));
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
  f = await fixture({ initial: { maxSeconds: 60 }, decisions: ['Voice input', 'Recording time limit', 'Edit value', '30', 'Back', 'Review and save', () => { fs.writeFileSync(f.store.file, 'C7SECRET'); return 'Save changes'; }, 'Back', 'Cancel'] });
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

test('reader and remote detail report this process selection, not only the saved permission', async () => {
  const open = async flags => {
    const f = await fixture({ initial: { finalReaderEnabled: true, remoteControlEnabled: true }, flags, decisions: ['Spoken replies', 'Read other assistant replies', 'Back', 'Back', 'Optional workflows', 'Windows remote-control permission', 'Back', 'Back', 'Cancel'] });
    try {
      await f.commands['voice-settings']('', f.ctx);
      const title = label => f.menus.find(menu => menu.title.startsWith(label + '\n')).title;
      return { reader: title('Read other assistant replies'), control: title('Windows remote-control permission'), spoken: f.spoken.length, controls: f.controls.length };
    } finally { await f.close(); }
  };
  const none = await open({});
  assert.match(none.reader, /In use now: permission ON; this Pi process is not selected/);
  assert.doesNotMatch(none.reader, /In use now: ON\n/, 'a bare ON would read as active reading');
  assert.ok(none.reader.includes('permission ON; this Pi process is not selected (restart Pi with --voice-reader on)'), none.reader);
  assert.ok(none.control.includes('permission ON; this Pi process is not selected (restart Pi with --voice-control on)'), none.control);
  assert.equal(none.controls, 0);
  const reader = await open({ 'voice-reader': 'on' });
  assert.ok(reader.reader.includes('permission ON; this Pi process is selected with --voice-reader on'), reader.reader);
  assert.ok(reader.control.includes('this Pi process is not selected (restart Pi with --voice-control on)'), 'control selection is independent');
  const control = await open({ 'voice-control': 'on' });
  assert.ok(control.control.includes('permission ON; this Pi process is selected with --voice-control on'), control.control);
  assert.ok(control.reader.includes('this Pi process is not selected (restart Pi with --voice-reader on)'), 'reader selection is independent');
  assert.equal(control.controls, 1);
  const vetoed = await fixture({ initial: { finalReaderEnabled: false }, flags: { 'voice-reader': 'on' }, decisions: ['Spoken replies', 'Read other assistant replies', 'Back', 'Back', 'Cancel'] });
  try {
    await vetoed.commands['voice-settings']('', vetoed.ctx);
    assert.ok(vetoed.menus.find(menu => menu.title.startsWith('Read other assistant replies\n')).title.includes('permission OFF; this Pi process is selected with --voice-reader on, but the permission blocks it'));
  } finally { await vetoed.close(); }
});

for (const flags of [{}, { 'voice-auto-send': 'off' }]) test(`Use startup value on saved autoSend ON yields an unsent draft on the next capture (flags ${JSON.stringify(flags)})`, async () => {
  const f = await fixture({ initial: { autoSend: true }, flags, decisions: ['Voice input', 'Send dictated messages automatically', 'Use startup value', 'Back', 'Review and save', 'Save changes'] });
  try {
    const capture = async text => {
      await f.shortcuts.f6(f.ctx); const c = f.children.at(-1).child;
      for (const m of [{ type: 'ready' }, { type: 'recording' }, { type: 'processing', reason: 'timeout' }, { type: 'result', text }]) c.emit('message', m);
      c.emit('close', 0, null); await new Promise(resolve => setImmediate(resolve));
    };
    await f.commands['voice-settings']('', f.ctx);
    assert.deepEqual(f.store.read(), {}, 'the saved override is removed');
    assert.ok(f.notices.some(([text]) => text.startsWith(`Saved to ${f.store.file}. Changed:`)));
    await capture('after inherit');
    assert.deepEqual(f.sent, [], 'startup OFF applies to the next capture: nothing is submitted');
    assert.ok(f.drafts.some(text => String(text).includes('after inherit')), 'the transcript is left as an unsent draft');
  } finally { await f.close(); }
});

test('Review warns when Use startup value on autoSend resolves ON from the CLI, and cancel leaves nothing saved', async () => {
  const f = await fixture({ initial: { autoSend: false }, flags: { 'voice-auto-send': 'on' }, decisions: ['Voice input', 'Send dictated messages automatically', 'Use startup value', 'Back', 'Review and save', 'Back', 'Cancel'] });
  try {
    await f.commands['voice-settings']('', f.ctx);
    const review = f.menus.find(menu => menu.title.startsWith('Review '));
    assert.match(review.options[0], /OFF -> Startup: ON/);
    assert.match(review.title, /next capture will be sent automatically/i);
    assert.deepEqual(f.store.read(), { autoSend: false });
  } finally { await f.close(); }
});

// Audit scenario: TTS is turned on while its saved arguments still lack a command, so the full configuration preview fails.
for (const [flag, sends] of [['on', true], ['off', false]]) test(`with an otherwise invalid draft, Review still shows the CLI auto-send startup value (${flag})`, async () => {
  const { createVoiceSettingsStore } = await import('../spike/voice-settings.mjs');
  const f = await fixture({ initial: { autoSend: false, ttsEnabled: false, ttsArgs: ['adapter.mjs'] }, flags: { 'voice-auto-send': flag } });
  try {
    const other = createVoiceSettingsStore({ file: f.store.file });
    let warnedBeforeSave;
    f.decisions.push('Spoken replies', 'Spoken reply permission', 'ON', 'Back', 'Voice input', 'Send dictated messages automatically', 'Use startup value', 'Back', 'Review and save',
      ({ title }) => { warnedBeforeSave = /next capture will be sent automatically/i.test(title); other.update({ ttsCommand: process.execPath }); return 'Save changes'; }, 'Cancel');
    await f.commands['voice-settings']('', f.ctx);
    const detail = f.menus.find(menu => menu.title.startsWith('Send dictated messages automatically\n')).title;
    const review = f.menus.find(menu => menu.title.startsWith('Review '));
    assert.match(detail, new RegExp(`Startup: ${flag.toUpperCase()}`));
    assert.match(review.options[0], new RegExp(`OFF -> Startup: ${flag.toUpperCase()}`));
    assert.equal(warnedBeforeSave, sends, 'the warning reflects the startup value before the user saves');
    assert.doesNotMatch(review.title, /may be ON/);
    await f.shortcuts.f6(f.ctx); const c = f.children.at(-1).child;
    for (const m of [{ type: 'ready' }, { type: 'recording' }, { type: 'processing', reason: 'timeout' }, { type: 'result', text: 'synthetic transcript' }]) c.emit('message', m);
    c.emit('close', 0, null); await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.sent.length, sends ? 1 : 0);
    assert.equal(f.drafts.some(text => String(text).includes('synthetic transcript')), !sends);
  } finally { await f.close(); }
});

test('inactive voice runtime is stated in the detail, timing is reload-only and a save applies nothing', async () => {
  const f = await fixture({ flags: { 'voice-auto-send': 'bogus' }, decisions: ['Voice input', 'Send dictated messages automatically', 'Back', 'Recording time limit', 'Back', 'Back', 'Voice input', 'Send dictated messages automatically', 'OFF', 'Back', 'Review and save', 'Save changes'] });
  try {
    assert.ok(f.notices.some(([text]) => text.startsWith('Voice disabled:')), 'startup left the runtime inactive');
    await f.commands['voice-settings']('', f.ctx);
    for (const label of ['Send dictated messages automatically', 'Recording time limit']) {
      const title = f.menus.find(menu => menu.title.startsWith(label + '\n')).title;
      assert.match(title, /voice runtime is not active in this process/i);
      assert.doesNotMatch(title, /In use now: Not configured/);
      assert.match(title, /Requires \/reload or a restart; saving applies nothing in this process/);
      assert.doesNotMatch(title, /next capture/i);
    }
    assert.deepEqual(f.store.read(), { autoSend: false });
    const review = f.menus.find(menu => menu.title.startsWith('Review '));
    assert.match(review.options[0], /reload needed/);
    assert.doesNotMatch(review.options[0], /next capture/);
    const saved = f.notices.find(([text]) => text.startsWith('Saved to '))[0];
    assert.match(saved, /voice runtime is not active in this process.*\/reload or restart/i);
    assert.doesNotMatch(saved, /No reload required|apply to the next capture/);
    await f.shortcuts.f6(f.ctx); assert.equal(f.children.length, 0, 'the inactive runtime still starts no capture');
  } finally { await f.close(); }
});
