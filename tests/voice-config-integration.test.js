const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

async function fixture({ wizard = async () => {}, initial, speechBusy = false, mode = 'tui', idle = true, pending = false, strictWizard = true, rawFlags = {} } = {}) {
  const { install } = await import(process.env.PI_VOICE_TEST_ENTRY || '../voice-review.ts');
  const { createVoiceSettingsStore } = await import('../spike/voice-settings.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-config-integration-'));
  const store = createVoiceSettingsStore({ file: path.join(dir, 'voice-bridge.json') });
  if (initial) store.update(initial);
  const commands = {}, events = {}, flags = {}, shortcuts = {}, notices = [], calls = [], assertionErrors = [];
  let session = 'one';
  const audioAttempts = { capture: 0, playback: 0 };
  const terminalListeners = new Set();
  const ctx = { mode, hasUI: mode === 'tui', isIdle: () => idle, hasPendingMessages: () => pending,
    sessionManager: { getSessionId: () => session, getLeafId: () => 'root', getBranch: () => [] },
    ui: { notify: (...args) => notices.push(args), getEditorText: () => '', setStatus() {}, setWidget() {}, onTerminalInput: fn => { terminalListeners.add(fn); return () => terminalListeners.delete(fn); } } };
  const pi = { events: { emit() {} },
    registerFlag: (key, spec) => { flags[key] = spec.default; }, getFlag: key => Object.hasOwn(rawFlags, key) ? rawFlags[key] : flags[key],
    registerCommand: (key, spec) => { commands[key] = spec; }, registerShortcut: (key, spec) => { shortcuts[key] = spec.handler; },
    on: (key, callback) => { events[key] = callback; } };
  install(pi, { settingsStore: store, openVoiceConfig: async (context, options) => { calls.push(options); try { return await wizard(context, options); } catch (error) { if (strictWizard || error.code === 'ERR_ASSERTION') assertionErrors.push(error); throw error; } },
    setupEngine: { createReferencePlan() { throw Error('Unexpected planning'); }, executeReferencePlan() { throw Error('Unexpected execution'); }, validateVoiceSetup: async () => ({ ok: true, errors: [], notes: [] }) },
    spawn() { audioAttempts.capture++; throw Error('Unexpected microphone'); },
    speech: { busy: () => speechBusy, stop: async () => true, whenIdle: async () => true, start() { throw Error('Unexpected playback'); }, startSegments() { throw Error('Unexpected playback'); } } });
  await events.session_start({}, ctx);
  return { commands, events, shortcuts, notices, calls, assertionErrors, audioAttempts, ctx, store, terminal: data => [...terminalListeners].forEach(fn => fn(data)), terminalResponses: data => [...terminalListeners].map(fn => fn(data)), setSession: value => { session = value; },
    close: async () => { await events.session_shutdown({}, ctx); fs.rmSync(dir, { recursive: true, force: true }); } };
}

const configure = async f => { await f.commands['voice-bridge'].handler('config', f.ctx); if (f.assertionErrors.length) throw f.assertionErrors.shift(); };
const captureAssertions = (errors, callback) => async (...args) => { try { return await callback(...args); } catch (error) { if (error?.code === 'ERR_ASSERTION') errors.push(error); throw error; } };

test('voice-bridge registers pure config completion without replacing existing commands', async () => {
  const f = await fixture();
  try {
    assert.ok(f.commands['voice-bridge']); assert.ok(f.commands.voice); assert.ok(f.commands['voice-settings']);
    const complete = f.commands['voice-bridge'].getArgumentCompletions;
    assert.deepEqual(complete(''), [{ value: 'config', label: 'config' }, { value: 'doctor', label: 'doctor' }]);
    assert.deepEqual(complete('doc'), [{ value: 'doctor', label: 'doctor' }]);
    assert.deepEqual(complete('con'), [{ value: 'config', label: 'config' }]);
    for (const prefix of ['other', 'config ', 'config extra']) assert.equal(complete(prefix), null);
    assert.equal(f.calls.length, 0);
    await f.commands['voice-bridge'].handler('', f.ctx);
    await f.commands['voice-bridge'].handler('config extra', f.ctx);
    assert.equal(f.calls.length, 0); assert.equal(fs.existsSync(f.store.file), false);
  } finally { await f.close(); }
});

test('wizard persists only its patch and reports pending modes without opening audio', async () => {
  const root = path.resolve('configured-stt');
  const f = await fixture({ initial: { autoSend: false, busySteering: true }, wizard: async (_ctx, options) => {
    const patch = { sttEnabled: true, ttsEnabled: false, sttRuntime: root };
    const desired = await options.prepare(patch);
    assert.equal(desired.busySteering, true); assert.equal(desired.ttsEnabled, false);
    const result = await options.save(patch);
    assert.ok(result.pendingReload.includes('ttsEnabled'));
    assert.ok(result.pendingReload.includes('sttRuntime'));
  } });
  try { await configure(f); assert.deepEqual(f.store.read(), { autoSend: false, busySteering: true, sttEnabled: true, ttsEnabled: false, sttRuntime: root }); }
  finally { await f.close(); }
});

test('wizard remains available when the current voice runtime configuration is disabled', async () => {
  const f = await fixture({ initial: { ttsArgs: ['invalid-without-command'] }, wizard: async (_ctx, options) => {
    assert.equal(options.preview.values, null, 'invalid effective state must be presented as unavailable, not block repair');
    const patch = { ttsArgs: null, ttsEnabled: false };
    await options.prepare(patch); await options.save(patch);
  } });
  try { assert.ok(f.notices.some(([s]) => s.startsWith('Voice disabled:'))); await configure(f); assert.deepEqual(f.store.read(), { ttsEnabled: false }); }
  finally { await f.close(); }
});

test('reference selection cannot silently inherit an environment custom backend', async () => {
  const old = process.env.PI_VOICE_STT_ADAPTER;
  process.env.PI_VOICE_STT_ADAPTER = path.resolve('environment-adapter.mjs');
  const f = await fixture({ wizard: async (_ctx, options) => {
    assert.throws(() => options.prepare({ sttAdapter: null }), /PI_VOICE_STT_ADAPTER|environment/i);
  } });
  try { await configure(f); assert.equal(fs.existsSync(f.store.file), false); }
  finally { await f.close(); if (old === undefined) delete process.env.PI_VOICE_STT_ADAPTER; else process.env.PI_VOICE_STT_ADAPTER = old; }
});

test('wizard review uses independent stored/preview copies and frozen effective inputs', async () => {
  const f = await fixture({ initial: { ttsCommand: process.execPath, ttsArgs: ['reviewed'], ttsOptions: { voice: 'reviewed' } }, wizard: async (_ctx, options) => {
    options.initial.ttsOptions.voice = 'mutated initial';
    options.preview.values.ttsOptions.voice = 'mutated preview';
    assert.equal(f.store.read().ttsOptions.voice, 'reviewed');
    const patch = { sttEnabled: false, ttsEnabled: true };
    f.store.update({ ttsArgs: ['unreviewed'] });
    assert.deepEqual(options.prepare(patch).ttsArgs, ['reviewed']);
    assert.throws(() => options.checkReviewed(patch), /changed since review|changed while setup/i);
    assert.throws(() => options.save(patch), /changed since review|changed while setup/i);
  } });
  try { await configure(f); assert.deepEqual(f.store.read().ttsArgs, ['unreviewed']); }
  finally { await f.close(); }
});

for (const key of ['ttsCommand', 'ttsArgs', 'ttsOptions']) test(`wizard rejects schema-valid drift of kept ${key} before effects`, async () => {
  const initial = { ttsCommand: process.execPath, ttsArgs: ['reviewed'], ttsOptions: { voice: 'reviewed' } };
  const changed = { ttsCommand: path.resolve('another-adapter.exe'), ttsArgs: ['unreviewed'], ttsOptions: { voice: 'unreviewed' } };
  const f = await fixture({ initial, wizard: async (_ctx, options) => {
    const patch = { sttEnabled: false, ttsEnabled: true };
    options.prepare(patch); f.store.update({ [key]: changed[key] });
    assert.throws(() => options.checkReviewed(patch), /changed since review|changed while setup/i);
    assert.throws(() => options.save(patch), /changed since review|changed while setup/i);
  } });
  try { await configure(f); assert.deepEqual(f.store.read()[key], changed[key]); }
  finally { await f.close(); }
});

test('wizard guards inherited values and provenance without persisting kept environment options', async () => {
  const old = process.env.PI_VOICE_TTS_OPTIONS;
  process.env.PI_VOICE_TTS_OPTIONS = '{"voice":"reviewed"}';
  const f = await fixture({ initial: { ttsCommand: process.execPath }, wizard: async (_ctx, options) => {
    assert.equal(options.preview.sources.ttsOptions, 'environment');
    const patch = { sttEnabled: false, ttsEnabled: true };
    assert.deepEqual(options.prepare(patch).ttsOptions, { voice: 'reviewed' });
    f.store.update({ ttsOptions: { voice: 'reviewed' } });
    assert.throws(() => options.checkReviewed(patch), /changed since review|changed while setup/i, 'equal values with different provenance require review');
  } });
  try { await configure(f); }
  finally { await f.close(); if (old === undefined) delete process.env.PI_VOICE_TTS_OPTIONS; else process.env.PI_VOICE_TTS_OPTIONS = old; }
});

test('unavailable effective preview still identifies inherited input sources and permits repair', async () => {
  const old = process.env.PI_VOICE_STT_OPTIONS;
  process.env.PI_VOICE_STT_OPTIONS = '{"language":"en"}';
  const f = await fixture({ initial: { ttsArgs: ['dormant'] }, wizard: async (_ctx, options) => {
    assert.equal(options.preview.values, null);
    assert.equal(options.preview.sources.sttOptions, 'environment');
    assert.equal(options.preview.inputs.sttOptions.available, true);
    assert.deepEqual(options.preview.inputs.sttOptions.value, { language: 'en' });
    const patch = { sttEnabled: true, ttsEnabled: false };
    assert.deepEqual(options.prepare(patch).sttOptions, { language: 'en' });
    options.checkReviewed(patch); options.save(patch);
  } });
  try { await configure(f); assert.equal(Object.hasOwn(f.store.read(), 'sttOptions'), false); }
  finally { await f.close(); if (old === undefined) delete process.env.PI_VOICE_STT_OPTIONS; else process.env.PI_VOICE_STT_OPTIONS = old; }
});

test('malformed inherited input remains unavailable until explicitly replaced, without exposing its content', async () => {
  const old = process.env.PI_VOICE_STT_OPTIONS;
  process.env.PI_VOICE_STT_OPTIONS = 'PRIVATE_INVALID_OPTIONS';
  const f = await fixture({ initial: { ttsEnabled: false }, wizard: async (_ctx, options) => {
    assert.equal(options.preview.values, null);
    assert.deepEqual(options.preview.inputs.sttOptions, { available: false });
    assert.doesNotMatch(JSON.stringify(options.preview), /PRIVATE_INVALID_OPTIONS/);
    const patch = { sttEnabled: true, ttsEnabled: false, sttOptions: { language: 'en' } };
    options.prepare(patch); options.checkReviewed(patch); options.save(patch);
  } });
  try {
    await configure(f); assert.deepEqual(f.store.read().sttOptions, { language: 'en' });
    assert.equal(process.env.PI_VOICE_STT_OPTIONS, 'PRIVATE_INVALID_OPTIONS');
    assert.doesNotMatch(JSON.stringify(f.notices), /PRIVATE_INVALID_OPTIONS/);
  } finally { await f.close(); if (old === undefined) delete process.env.PI_VOICE_STT_OPTIONS; else process.env.PI_VOICE_STT_OPTIONS = old; }
});

test('wizard checks changed inherited environment values before effects', async () => {
  const old = process.env.PI_VOICE_TTS_OPTIONS;
  process.env.PI_VOICE_TTS_OPTIONS = '{"voice":"reviewed"}';
  const f = await fixture({ initial: { ttsCommand: process.execPath }, wizard: async (_ctx, options) => {
    const patch = { sttEnabled: false, ttsEnabled: true };
    options.prepare(patch); process.env.PI_VOICE_TTS_OPTIONS = '{"voice":"unreviewed"}';
    assert.throws(() => options.checkReviewed(patch), /changed since review|changed while setup/i);
  } });
  try { await configure(f); assert.equal(Object.hasOwn(f.store.read(), 'ttsOptions'), false); }
  finally { await f.close(); if (old === undefined) delete process.env.PI_VOICE_TTS_OPTIONS; else process.env.PI_VOICE_TTS_OPTIONS = old; }
});

for (const key of ['ttsArgs', 'ttsCommand']) test(`wizard rechecks kept ${key} under the actual save lock`, async () => {
  const initial = { ttsCommand: process.execPath, ttsArgs: ['reviewed'] };
  const changed = { ttsCommand: path.resolve('another-adapter.exe'), ttsArgs: ['winner'] };
  const f = await fixture({ initial, wizard: async (_ctx, options) => {
    const patch = { sttEnabled: false, ttsEnabled: true }; options.prepare(patch); options.checkReviewed(patch);
    const update = f.store.update;
    f.store.update = (values, validation) => {
      f.store.update = update; update({ [key]: changed[key] });
      return update(values, validation);
    };
    assert.throws(() => options.save(patch), /changed since review|changed while setup/i);
    assert.deepEqual(f.store.read()[key], changed[key]);
    assert.equal(Object.hasOwn(f.store.read(), 'sttEnabled'), false, 'stale wizard patch must not be saved');
  } });
  try { await configure(f); }
  finally { await f.close(); }
});

test('explicit Inherit rechecks the newly exposed environment value under the save lock', async () => {
  const old = process.env.PI_VOICE_TTS_OPTIONS;
  process.env.PI_VOICE_TTS_OPTIONS = '{"voice":"reviewed environment"}';
  const initial = { ttsCommand: process.execPath, ttsOptions: { voice: 'saved' } };
  const f = await fixture({ initial, wizard: async (_ctx, options) => {
    const patch = { sttEnabled: false, ttsEnabled: true, ttsOptions: null };
    assert.deepEqual(options.prepare(patch).ttsOptions, { voice: 'reviewed environment' });
    options.checkReviewed(patch);
    const update = f.store.update;
    f.store.update = (values, validation) => {
      f.store.update = update; process.env.PI_VOICE_TTS_OPTIONS = '{"voice":"unreviewed environment"}';
      return update(values, validation);
    };
    assert.throws(() => options.save(patch), /changed since review/i);
    assert.deepEqual(f.store.read(), initial);
  } });
  try { await configure(f); }
  finally { await f.close(); if (old === undefined) delete process.env.PI_VOICE_TTS_OPTIONS; else process.env.PI_VOICE_TTS_OPTIONS = old; }
});

for (const key of ['sttAdapter', 'sttRuntime', 'sttOptions']) test(`custom STT setup rejects drift of reviewed ${key}`, async () => {
  const initial = { sttAdapter: path.resolve('adapter.mjs'), sttRuntime: path.resolve('runtime'), sttOptions: { language: 'en' }, ttsEnabled: false };
  const changed = { sttAdapter: path.resolve('other-adapter.mjs'), sttRuntime: path.resolve('other-runtime'), sttOptions: { language: 'it' } };
  const f = await fixture({ initial, wizard: async (_ctx, options) => {
    const patch = { sttEnabled: true, ttsEnabled: false }; options.prepare(patch);
    f.store.update({ [key]: changed[key] });
    assert.throws(() => options.checkReviewed(patch), /changed since review/i);
  } });
  try { await configure(f); assert.deepEqual(f.store.read()[key], changed[key]); }
  finally { await f.close(); }
});

test('reference STT model path is part of the reviewed backend identity', async () => {
  const initial = { sttRuntime: path.resolve('runtime'), sttModels: path.resolve('models'), ttsEnabled: false };
  const f = await fixture({ initial, wizard: async (_ctx, options) => {
    const patch = { sttEnabled: true, ttsEnabled: false }; options.prepare(patch);
    f.store.update({ sttModels: path.resolve('other-models') });
    assert.throws(() => options.checkReviewed(patch), /changed since review/i);
  } });
  try { await configure(f); assert.equal(f.store.read().sttModels, path.resolve('other-models')); }
  finally { await f.close(); }
});

test('wizard merges unrelated concurrent preferences while keeping backend inputs and source', async () => {
  const initial = { ttsCommand: process.execPath, ttsArgs: ['reviewed'] };
  const f = await fixture({ initial, wizard: async (_ctx, options) => {
    const patch = { sttEnabled: false, ttsEnabled: true };
    options.prepare(patch); f.store.update({ busySteering: true });
    options.checkReviewed(patch); options.save(patch);
  } });
  try { await configure(f); assert.deepEqual(f.store.read(), { ...initial, busySteering: true, sttEnabled: false, ttsEnabled: true }); }
  finally { await f.close(); }
});

test('custom TTS setup merges concurrent edits to unused reference paths', async () => {
  const f = await fixture({ initial: { ttsCommand: process.execPath }, wizard: async (_ctx, options) => {
    const patch = { sttEnabled: false, ttsEnabled: true };
    options.prepare(patch); f.store.update({ kokoroDir: path.resolve('other-reference-root') });
    options.checkReviewed(patch); options.save(patch);
  } });
  try { await configure(f); assert.equal(f.store.read().kokoroDir, path.resolve('other-reference-root')); assert.equal(f.store.read().ttsEnabled, true); }
  finally { await f.close(); }
});

test('setup speech disclosure facts distinguish pending reader permission from the process selection and active modes', async () => {
  for (const [raw, desiredReader] of [['on', true], ['off', false]]) {
    const f = await fixture({ initial: { finalReaderEnabled: false, ttsEnabled: false }, rawFlags: { 'voice-reader': raw }, wizard: async (_ctx, options) => {
      assert.deepEqual(options.speechContext, { runtimeAvailable: true, activeReader: false, activeTts: false, desiredReader, readerSelected: raw === 'on' });
      assert.equal(options.preview.values.finalReaderEnabled, true, 'the preview row remains the PERMISSION');
    } });
    try {
      f.store.update({ finalReaderEnabled: true }); await configure(f);
      assert.deepEqual(f.store.read(), { finalReaderEnabled: true, ttsEnabled: false });
      assert.deepEqual(f.audioAttempts, { capture: 0, playback: 0 });
    } finally { await f.close(); }
  }
});

test('setup reports active reader facts as the selected mode, never as saved ON alone', async () => {
  for (const [raw, active] of [['on', true], ['off', false]]) {
    const f = await fixture({ initial: { finalReaderEnabled: true, ttsEnabled: true }, rawFlags: { 'voice-reader': raw }, wizard: async (_ctx, options) => {
      assert.deepEqual(options.speechContext, { runtimeAvailable: true, activeReader: active, activeTts: true, desiredReader: active, readerSelected: active });
    } });
    try { await configure(f); assert.deepEqual(f.audioAttempts, { capture: 0, playback: 0 }); assert.deepEqual(f.store.read(), { finalReaderEnabled: true, ttsEnabled: true }); }
    finally { await f.close(); }
  }
});

test('setup reader facts: exact saved absent/true/false x raw off/on matrix and selection stays raw', async () => {
  const expected = { absent: { off: false, on: true }, true: { off: false, on: true }, false: { off: false, on: false } };
  for (const [saved, row] of Object.entries(expected)) for (const [raw, reads] of Object.entries(row)) {
    const f = await fixture({ initial: saved === 'absent' ? { ttsEnabled: true } : { finalReaderEnabled: saved === 'true', ttsEnabled: true }, rawFlags: { 'voice-reader': raw }, wizard: async (_ctx, options) => {
      assert.deepEqual(options.speechContext, { runtimeAvailable: true, activeReader: reads, activeTts: true, desiredReader: reads, readerSelected: raw === 'on' }, `${saved}/${raw}`);
      assert.equal(options.preview.values.finalReaderEnabled, saved === 'false' ? false : saved === 'true' || raw === 'on', 'permission row, not selection');
    } });
    try { await configure(f); } finally { await f.close(); }
  }
});

test('setup selection is independent of the remote-control flag', async () => {
  for (const [reader, control] of [['on', 'off'], ['off', 'on'], ['on', 'on'], ['off', 'off']]) {
    const f = await fixture({ initial: { ttsEnabled: true }, rawFlags: { 'voice-reader': reader, 'voice-control': control }, wizard: async (_ctx, options) => {
      assert.equal(options.speechContext.readerSelected, reader === 'on'); assert.equal(options.speechContext.activeReader, reader === 'on');
    } });
    try { await configure(f); } finally { await f.close(); }
  }
});

test('legacy saved reader/control keys never become setup reader facts or generic preferences', async () => {
  const initial = { readerEnabled: true, orchestratorEnabled: true, ttsEnabled: true };
  for (const raw of ['off', 'on']) {
    const f = await fixture({ initial, rawFlags: { 'voice-reader': raw, 'voice-orchestrator-reader': 'on' }, wizard: async (_ctx, options) => {
      assert.deepEqual(options.speechContext, { runtimeAvailable: true, activeReader: raw === 'on', activeTts: true, desiredReader: raw === 'on', readerSelected: raw === 'on' });
      assert.equal(options.preview.values.finalReaderEnabled, raw === 'on'); assert.equal(options.preview.values.remoteControlEnabled, false);
      assert.equal(Object.hasOwn(options.preview.values, 'readerEnabled'), false); assert.equal(Object.hasOwn(options.preview.values, 'orchestratorEnabled'), false);
    } });
    try { await configure(f); assert.deepEqual(f.store.read(), initial); assert.deepEqual(f.audioAttempts, { capture: 0, playback: 0 }); }
    finally { await f.close(); }
  }
});

test('setup reports unavailable active runtime without claiming desired settings are active', async () => {
  const f = await fixture({ initial: { ttsArgs: ['without-command'] }, wizard: async (_ctx, options) => {
    assert.equal(options.speechContext.runtimeAvailable, false);
    assert.equal(options.speechContext.desiredReader, undefined);
    assert.equal(options.speechContext.readerSelected, false);
    assert.equal(options.preview.values, null);
  } });
  try { await configure(f); assert.deepEqual(f.store.read(), { ttsArgs: ['without-command'] }); assert.deepEqual(f.audioAttempts, { capture: 0, playback: 0 }); }
  finally { await f.close(); }
});

test('setup can have valid desired reader preferences while its active runtime remains unavailable', async () => {
  for (const [raw, desired] of [['on', true], ['off', false]]) {
    const f = await fixture({ initial: { ttsArgs: ['without-command'] }, rawFlags: { 'voice-reader': raw }, wizard: async (_ctx, options) => {
      assert.equal(Object.hasOwn(options.speechContext, 'ownerVerified'), false);
      assert.equal(options.speechContext.runtimeAvailable, false);
      assert.equal(options.speechContext.activeReader, false);
      assert.equal(options.speechContext.readerSelected, raw === 'on');
      assert.equal(options.speechContext.desiredReader, desired);
      assert.equal(options.preview.values.finalReaderEnabled, true);
    } });
    try {
      f.store.update({ ttsArgs: null, finalReaderEnabled: true }); await configure(f);
      assert.deepEqual(f.store.read(), { finalReaderEnabled: true });
      assert.deepEqual(f.audioAttempts, { capture: 0, playback: 0 });
    } finally { await f.close(); }
  }
});

test('RPC, nonidle, pending input and active speech never open configuration UI', async () => {
  for (const options of [{ mode: 'rpc' }, { idle: false }, { pending: true }, { speechBusy: true }]) {
    const f = await fixture(options);
    try { await configure(f); assert.equal(f.calls.length, 0); assert.equal(fs.existsSync(f.store.file), false); }
    finally { await f.close(); }
  }
});

test('configuration blocks capture and concurrent wizard invocations until actual completion', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const f = await fixture({ wizard: async (_ctx, options) => {
    await f.shortcuts.f6(f.ctx);
    await configure(f);
    await gate;
    assert.equal(options.signal.aborted, false);
  } });
  try {
    const done = configure(f);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.calls.length, 1);
    assert.ok(f.notices.some(([s]) => /Close|configuration|settings/i.test(s)));
    release(); await done;
    assert.equal(fs.existsSync(f.store.file), false);
  } finally { release(); await f.close(); }
});

test('context invalidation aborts setup and prevents late persistence', async () => {
  for (const event of ['session_before_switch', 'before_agent_start', 'session_shutdown']) {
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const f = await fixture({ wizard: async (_ctx, options) => {
      await gate;
      assert.equal(options.signal.aborted, true);
      assert.throws(() => options.prepare({ ttsEnabled: false }), /cancel|abort|context|session/i);
      assert.throws(() => options.save({ ttsEnabled: false }), /cancel|abort|context|session/i);
    } });
    try {
      const done = configure(f);
      await new Promise(resolve => setImmediate(resolve));
      await f.events[event]({}, f.ctx);
      release(); await done;
      assert.equal(fs.existsSync(f.store.file), false);
    } finally { release(); await f.close(); }
  }
});

test('Esc cancels an approved running setup without committing settings', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const f = await fixture({ wizard: async (_ctx, options) => {
    await gate;
    assert.equal(options.signal.aborted, true);
    assert.throws(() => options.save({ ttsEnabled: false }), /cancel|abort|context/i);
  } });
  try {
    const done = configure(f);
    await new Promise(resolve => setImmediate(resolve));
    const responses = f.terminalResponses('\x1b');
    assert.ok(responses.some(response => response?.consume === true), 'Esc must remain consumed when no editor is awaiting it');
    assert.ok(globalThis[Symbol.for('pi-voice-bridge.setup')], 'cancellation cannot release an unsettled setup');
    release(); await done;
    assert.equal(globalThis[Symbol.for('pi-voice-bridge.setup')], undefined);
    assert.equal(fs.existsSync(f.store.file), false);
  } finally { release(); await f.close(); }
});

test('session identity changes prevent setup persistence without changing the settings file', async () => {
  const f = await fixture({ wizard: async (_ctx, options) => {
    f.setSession('two');
    assert.throws(() => options.save({ ttsEnabled: false }), /session|context/i);
  } });
  try { await configure(f); assert.equal(fs.existsSync(f.store.file), false); }
  finally { await f.close(); }
});

test('replacement runtime blocks capture until the old setup actually settles after abort', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const old = await fixture({ wizard: async () => { await gate; } });
  let replacement;
  try {
    const done = configure(old);
    await new Promise(resolve => setImmediate(resolve));
    await old.events.session_shutdown({}, old.ctx);
    replacement = await fixture();
    await replacement.shortcuts.f6(replacement.ctx);
    assert.equal(replacement.audioAttempts.capture, 0);
    await configure(replacement);
    assert.equal(replacement.calls.length, 0);
    release(); await done;
    await configure(replacement);
    assert.equal(replacement.calls.length, 1);
  } finally { release(); await old.close(); if (replacement) await replacement.close(); }
});

for (const timing of ['before effects', 'after install']) test(`real wizard rejects drift ${timing}`, async () => {
  const { openVoiceConfig, LABELS } = await import('../spike/voice-config-ui.mjs');
  const counts = { plan: 0, execute: 0, validate: 0, confirm: 0, review: 0 };
  const callbackErrors = [], checked = callback => captureAssertions(callbackErrors, callback);
  const answers = [LABELS.tts, LABELS.backendOnly, LABELS.install, LABELS.inherit, LABELS.clear];
  const inputs = [];
  let f, directory, marker;
  f = await fixture({ strictWizard: true, initial: { ttsCommand: process.execPath, ttsArgs: ['reviewed'] }, wizard: async (ctx, options) => {
    directory = path.join(path.dirname(f.store.file), 'reference'); marker = path.join(directory, 'marker.txt');
    inputs.push(directory, process.execPath);
    ctx.ui.select = checked(async (title, choices) => {
      if (title.startsWith('Review setup plan')) { counts.review++; return 'Continue'; }
      const answer = answers.shift(); assert.ok(choices.includes(answer), `unexpected selection: ${title}`); return answer;
    });
    ctx.ui.input = checked(async () => { assert.ok(inputs.length, 'unexpected input'); return inputs.shift(); });
    ctx.ui.confirm = checked(async () => { counts.confirm++; if (timing === 'before effects') f.store.update({ ttsArgs: ['winner'] }); return true; });
    return openVoiceConfig(ctx, { ...options,
      planReference: checked(async request => { counts.plan++; assert.deepEqual(request, { kind: 'tts', directory, python: process.execPath }); return { kind: 'tts', directory, summary: 'fixture', patch: { kokoroDir: directory, python: process.execPath } }; }),
      executeReference: checked(async (plan, execution) => { counts.execute++; assert.equal(plan.directory, directory); assert.equal(execution.approved, true); fs.mkdirSync(directory); fs.writeFileSync(marker, 'fixture'); f.store.update({ ttsArgs: ['winner'] }); }),
      validate: async () => { counts.validate++; return { ok: true, errors: [], notes: [] }; },
    });
  } });
  try {
    await configure(f);
    if (callbackErrors.length) throw callbackErrors[0];
    assert.deepEqual(answers, []); assert.deepEqual(inputs, []);
    assert.ok(counts.review > 0); assert.equal(counts.confirm, 1); assert.equal(counts.plan, 1);
    assert.equal(counts.execute, timing === 'before effects' ? 0 : 1);
    assert.equal(counts.validate, timing === 'before effects' ? 0 : 1);
    assert.deepEqual(f.store.read(), { ttsCommand: process.execPath, ttsArgs: ['winner'] });
    assert.ok(f.notices.some(([message, level]) => level === 'error' && /Voice configuration failed:.*changed/i.test(message)));
    assert.ok(!f.notices.some(([message]) => message.startsWith('Saved to ')));
    if (timing === 'before effects') assert.equal(fs.existsSync(directory), false);
    else assert.equal(fs.readFileSync(marker, 'utf8'), 'fixture');
  } finally { await f.close(); }
});

test('real wizard Edit preserves valid inherited options while repairing another direction', async () => {
  const { openVoiceConfig, LABELS } = await import('../spike/voice-config-ui.mjs');
  const old = process.env.PI_VOICE_STT_OPTIONS;
  process.env.PI_VOICE_STT_OPTIONS = '{"language":"fr"}';
  const callbackErrors = [], checked = callback => captureAssertions(callbackErrors, callback);
  const answers = [LABELS.stt, LABELS.existing, LABELS.edit]; let prefilled, noticeStart;
  const initial = { sttRuntime: path.resolve('runtime'), sttModels: path.resolve('models'), ttsArgs: ['dormant'] };
  const f = await fixture({ initial, wizard: async (ctx, options) => {
    assert.equal(options.preview.values, null); noticeStart = f.notices.length;
    ctx.ui.select = checked(async (title, choices) => { if (title.startsWith('Review setup plan')) return 'Continue'; const answer = answers.shift(); assert.ok(choices.includes(answer)); return answer; });
    ctx.ui.input = async () => '';
    ctx.ui.editor = checked(async (_title, value) => { prefilled = value; assert.equal(value, '{"language":"fr"}'); return ''; });
    ctx.ui.confirm = async () => true;
    return openVoiceConfig(ctx, options);
  } });
  try {
    await configure(f); if (callbackErrors.length) throw callbackErrors[0];
    assert.deepEqual(answers, []); assert.equal(prefilled, '{"language":"fr"}');
    assert.deepEqual(f.store.read(), { ...initial, sttEnabled: true, ttsEnabled: false, sttOptions: { language: 'fr' } });
    assert.equal(process.env.PI_VOICE_STT_OPTIONS, '{"language":"fr"}');
    assert.deepEqual(f.audioAttempts, { capture: 0, playback: 0 });
    assert.equal(f.notices.slice(noticeStart).some(([, level]) => level === 'error'), false);
  } finally { await f.close(); if (old === undefined) delete process.env.PI_VOICE_STT_OPTIONS; else process.env.PI_VOICE_STT_OPTIONS = old; }
});

test('wizard errors release ownership and preserve settings', async () => {
  const f = await fixture({ initial: { autoSend: false }, strictWizard: false, wizard: async () => { throw Error('setup interrupted'); } });
  try { await configure(f); await configure(f); assert.equal(f.calls.length, 2); assert.deepEqual(f.store.read(), { autoSend: false }); assert.ok(f.notices.some(([s]) => s.includes('setup interrupted'))); }
  finally { await f.close(); }
});
