const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tick = () => new Promise(resolve => setImmediate(resolve));
async function fixture({ initial = {}, inspect, busy = false } = {}) {
  const { install } = await import('../voice-review.ts');
  const { createVoiceSettingsStore } = await import('../spike/voice-settings.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice session doctor '));
  const store = createVoiceSettingsStore({ file: path.join(dir, 'voice-bridge.json') }); store.update(initial);
  const commands = {}, events = {}, flags = {}, notices = [], reports = [], checks = [], children = [];
  let session = 'one', leaf = 'root';
  const ctx = { mode: 'tui', hasUI: true, isIdle: () => true, hasPendingMessages: () => false,
    sessionManager: { getSessionId: () => session, getLeafId: () => leaf, getBranch: () => [] },
    ui: { notify: (...args) => notices.push(args), onTerminalInput: () => () => {}, getEditorText: () => '', setStatus() {}, setWidget() {} } };
  const pi = { registerFlag: (name, value) => { flags[name] = value.default; }, getFlag: name => flags[name], registerCommand: (name, spec) => { commands[name] = spec; }, registerShortcut() {}, on: (name, callback) => { events[name] = callback; } };
  install(pi, { settingsStore: store,
    spawn() { children.push('capture'); throw Error('Unexpected capture'); },
    speech: { busy: () => busy, stop: async () => true, whenIdle: async () => true, start() { throw Error('Unexpected playback'); }, startSegments() { throw Error('Unexpected playback'); } },
    checkVoiceConfiguration: async (config, selectors) => { checks.push({ config, selectors }); if (inspect) await inspect(config, selectors); return { ok: true, checks: [{ code: 'fixture', status: 'not-checked', label: 'Inference/audio' }], errors: [], notes: [] }; },
    openVoiceDoctor: async (_ctx, options) => { reports.push(options); },
  });
  await events.session_start({}, ctx);
  return { commands, events, flags, notices, reports, checks, children, ctx, store, setSession: value => { session = value; }, setLeaf: value => { leaf = value; },
    doctor: () => commands['voice-bridge'].handler('doctor', ctx), close: async () => { await events.session_shutdown({}, ctx); fs.rmSync(dir, { recursive: true, force: true }); } };
}

test('doctor separates saved, resolved desired and frozen active snapshots without applying preferences', async () => {
  const oldCommand = path.resolve('old-adapter.exe'), newCommand = path.resolve('new-adapter.exe');
  const f = await fixture({ initial: { sttEnabled: false, ttsEnabled: true, ttsCommand: oldCommand } });
  try {
    f.store.update({ sttEnabled: true, ttsEnabled: false, ttsCommand: newCommand });
    const saved = fs.readFileSync(f.store.file);
    await f.doctor();
    assert.equal(f.reports.length, 1); assert.equal(f.checks.length, 1);
    const report = f.reports[0];
    assert.equal(report.saved.ttsCommand, newCommand);
    assert.equal(report.desired.ttsEnabled, false);
    assert.equal(report.active.ttsEnabled, true);
    assert.equal(report.active.ttsCommand, oldCommand);
    assert.equal(f.checks[0].config.ttsCommand, oldCommand);
    assert.equal(f.checks[0].selectors.sttEnabled, false);
    assert.equal(f.checks[0].selectors.ttsEnabled, true);
    assert.ok(report.pendingReload.includes('ttsEnabled'));
    assert.deepEqual(fs.readFileSync(f.store.file), saved);
    assert.deepEqual(f.children, []);
    await f.doctor(); assert.equal(f.checks[1].config.ttsCommand, oldCommand, 'Doctor must not activate the desired adapter');
  } finally { await f.close(); }
});

test('desired uses CLI bootstrap and environment but active stays at session activation', async () => {
  const old = process.env.PI_VOICE_TTS_COMMAND;
  process.env.PI_VOICE_TTS_COMMAND = path.resolve('environment-old.exe');
  const f = await fixture({ initial: { sttEnabled: false } });
  try {
    process.env.PI_VOICE_TTS_COMMAND = path.resolve('environment-new.exe');
    f.flags['voice-tts'] = 'off';
    await f.doctor();
    assert.equal(f.reports[0].saved.ttsEnabled, undefined);
    assert.equal(f.reports[0].desired.ttsEnabled, false);
    assert.equal(f.reports[0].active.ttsEnabled, true);
    assert.equal(f.checks[0].config.ttsCommand, path.resolve('environment-old.exe'));
    assert.equal(process.env.PI_VOICE_TTS_COMMAND, path.resolve('environment-new.exe'));
  } finally { await f.close(); if (old === undefined) delete process.env.PI_VOICE_TTS_COMMAND; else process.env.PI_VOICE_TTS_COMMAND = old; }
});

test('disabled TTS keeps resolved dormant drafts without false pending, then reports only changed draft keys', async () => {
  const command = path.resolve('dormant-adapter.exe');
  const f = await fixture({ initial: { sttEnabled: false, ttsEnabled: false, ttsCommand: command, ttsArgs: ['--old'], ttsOptions: { token: 'old-sentinel' } } });
  try {
    await f.doctor();
    const first = f.reports[0];
    assert.equal(first.desired.ttsCommand, command);
    assert.deepEqual(first.desired.ttsArgs, ['--old']);
    assert.deepEqual(first.desired.ttsOptions, { token: 'old-sentinel' });
    assert.deepEqual(first.pendingReload, [], 'Unchanged loaded dormant drafts must not remain eternally pending');
    assert.equal(first.active.ttsCommand, undefined, 'Active runtime projection must remain stripped');
    assert.equal(f.checks[0].config.ttsCommand, undefined);
    assert.equal(f.checks[0].selectors.ttsEnabled, false);
    f.store.update({ ttsArgs: ['--new'], ttsOptions: { token: 'new-sentinel' } });
    await f.doctor();
    const second = f.reports[1];
    assert.deepEqual(second.desired.ttsArgs, ['--new']);
    assert.deepEqual(second.desired.ttsOptions, { token: 'new-sentinel' });
    assert.deepEqual(second.pendingReload.sort(), ['ttsArgs', 'ttsOptions']);
    assert.equal(second.active.ttsArgs, undefined);
    assert.deepEqual(f.children, []);
  } finally { await f.close(); }
});

test('desired retains environment-inherited dormant backend values separately from active runtime projection', async () => {
  const previous = process.env.PI_VOICE_TTS_COMMAND;
  process.env.PI_VOICE_TTS_COMMAND = path.resolve('inherited-dormant-old.exe');
  const f = await fixture({ initial: { sttEnabled: false, ttsEnabled: false } });
  try {
    await f.doctor(); assert.equal(f.reports[0].desired.ttsCommand, path.resolve('inherited-dormant-old.exe')); assert.deepEqual(f.reports[0].pendingReload, []);
    process.env.PI_VOICE_TTS_COMMAND = path.resolve('inherited-dormant-new.exe');
    await f.doctor(); assert.equal(f.reports[1].saved.ttsCommand, undefined); assert.equal(f.reports[1].desired.ttsCommand, path.resolve('inherited-dormant-new.exe')); assert.deepEqual(f.reports[1].pendingReload, ['ttsCommand']);
    assert.equal(f.checks[1].config.ttsCommand, undefined); assert.equal(f.checks[1].selectors.ttsEnabled, false);
  } finally { await f.close(); if (previous === undefined) delete process.env.PI_VOICE_TTS_COMMAND; else process.env.PI_VOICE_TTS_COMMAND = previous; }
});

test('invalid saved preferences do not hide a still-active snapshot or get reset', async () => {
  const f = await fixture({ initial: { sttEnabled: false, ttsEnabled: false } });
  try {
    fs.writeFileSync(f.store.file, '{invalid'); const before = fs.readFileSync(f.store.file);
    await f.doctor();
    assert.equal(f.reports.length, 1); assert.equal(f.reports[0].savedInvalid, true); assert.equal(f.reports[0].desiredInvalid, true);
    assert.equal(f.reports[0].running, true); assert.equal(f.checks.length, 1);
    assert.deepEqual(fs.readFileSync(f.store.file), before);
  } finally { await f.close(); }
});

test('failed activation is reported unavailable and never replaced by desired runtime', async () => {
  const f = await fixture({ initial: { ttsArgs: ['--draft-without-command'] } });
  try { await f.doctor(); assert.equal(f.reports[0].running, false); assert.equal(f.reports[0].desiredInvalid, true); assert.equal(f.checks.length, 0); }
  finally { await f.close(); }
});

test('session or branch change and lifecycle invalidation suppress late diagnostic UI', async () => {
  for (const change of ['session', 'leaf', 'event']) {
    let release, entered; const ready = new Promise(resolve => { entered = resolve; }); const gate = new Promise(resolve => { release = resolve; });
    const f = await fixture({ initial: { sttEnabled: false, ttsEnabled: false }, inspect: async () => { entered(); await gate; } });
    try {
      const done = f.doctor(); await tick();
      assert.equal(f.checks.length, 1, 'doctor must start an active-snapshot check');
      await ready;
      if (change === 'session') f.setSession('two'); else if (change === 'leaf') f.setLeaf('different'); else await f.events.session_before_switch({}, f.ctx);
      release(); await done; assert.equal(f.reports.length, 0, change);
      if (change === 'event') assert.equal(f.checks[0].selectors.signal.aborted, true);
    } finally { release(); await f.close(); }
  }
});

test('concurrent doctor and noninteractive/busy requests do not start checks or change runtime', async () => {
  let release; const gate = new Promise(resolve => { release = resolve; });
  const f = await fixture({ initial: { sttEnabled: false, ttsEnabled: false }, inspect: async () => gate });
  try { const done = f.doctor(); await tick(); await f.doctor(); assert.equal(f.checks.length, 1); release(); await done; }
  finally { release(); await f.close(); }
  for (const options of [{ busy: true }, {}]) {
    const blocked = await fixture(options);
    try { if (!options.busy) { blocked.ctx.mode = 'rpc'; blocked.ctx.hasUI = false; } await blocked.doctor(); assert.equal(blocked.checks.length, 0); }
    finally { await blocked.close(); }
  }
});

for (const reader of ['off', 'on']) for (const control of ['off', 'on']) test(`doctor receives both raw process selections independent of saved permissions (reader ${reader}, control ${control})`, async () => {
  const f = await fixture({ initial: { finalReaderEnabled: true, remoteControlEnabled: true } });
  try {
    f.flags['voice-reader'] = reader; f.flags['voice-control'] = control;
    await f.doctor();
    const report = f.reports[0];
    assert.equal(report.readerSelected, reader === 'on'); assert.equal(report.controlSelected, control === 'on');
    assert.equal(report.saved.finalReaderEnabled, true); assert.equal(report.desired.finalReaderEnabled, true); assert.equal(report.active.finalReaderEnabled, true, 'snapshots keep PERMISSION; selection is a separate raw boolean');
    assert.equal(f.checks[0].selectors.requireControlHost, control === 'on', 'control host is required only for a selected process');
    assert.deepEqual(f.children, []);
  } finally { await f.close(); }
});

test('doctor captures the raw selections before awaiting checks, so later flag changes cannot change the report', async () => {
  const f = await fixture({ inspect: async () => { f.flags['voice-reader'] = 'off'; f.flags['voice-control'] = 'off'; } });
  try {
    f.flags['voice-reader'] = 'on'; f.flags['voice-control'] = 'on';
    await f.doctor();
    assert.equal(f.reports[0].readerSelected, true); assert.equal(f.reports[0].controlSelected, true);
  } finally { await f.close(); }
});
