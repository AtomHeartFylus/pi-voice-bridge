const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const assets = [
  '.cache/stt/models/whisper-medium-Q8_0.gguf', '.cache/stt/models/silero-vad-v6.2-F32.gguf',
  '.cache/kokoro/venv-py313/Scripts/python.exe', '.cache/kokoro/models/kokoro-v1.0.onnx',
  '.cache/kokoro/models/voices-v1.0.bin',
];

async function fixture({ values = {}, mode = 'tui', hasUI = true, spawnFailure = false, hintDefaults } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-first-run-'));
  const { install } = await import('../voice-review.ts');
  const { createVoiceSettingsStore } = await import('../spike/voice-settings.mjs');
  const store = createVoiceSettingsStore({ file: path.join(dir, 'profile', 'voice-bridge.json') });
  let listener;
  const original = {};
  for (const k of ['PI_VOICE_STT_RUNTIME', 'PI_VOICE_STT_MODELS', 'PI_VOICE_KOKORO_DIR', 'PI_VOICE_PYTHON', 'PI_VOICE_STT_ADAPTER', 'PI_VOICE_TTS_COMMAND', 'PI_VOICE_STT_OPTIONS', 'PI_VOICE_TTS_OPTIONS', 'PI_VOICE_TTS_ARGS', 'SystemRoot']) { original[k] = process.env[k]; delete process.env[k]; }
  // The hint only covers the system drive; place this fixture there wherever the temp directory lives.
  process.env.SystemRoot = path.win32.join(path.parse(dir).root, 'Windows');
  if (Object.keys(values).length) { fs.mkdirSync(path.dirname(store.file), { recursive: true }); store.update(values); }
  const flags = {}, events = {}, shortcuts = {}, notices = [], children = [];
  const pi = { registerFlag: (n, v) => { flags[n] = v.default; }, getFlag: n => flags[n], registerCommand() {}, registerShortcut: (n, v) => { shortcuts[n] = v.handler; }, on: (n, f) => { events[n] = f; } };
  const ctx = { mode, hasUI, isIdle: () => true, hasPendingMessages: () => false, sessionManager: { getSessionId: () => 's', getLeafId: () => 'l', getBranch: () => [] }, ui: { notify: text => notices.push(text), onTerminalInput: fn => { listener = fn; return () => { listener = undefined; }; }, getEditorText: () => '', setStatus() {}, setWidget() {} } };
  const kokoro = path.join(dir, '.cache/kokoro');
  const setupHintDefaults = hintDefaults ?? { runtime: dir, models: path.join(dir, '.cache/stt/models'), kokoro, python: path.join(kokoro, 'venv-py313/Scripts/python.exe') };
  install(pi, { settingsStore: store, setupHintDefaults, spawn: () => { if (spawnFailure) throw Error('fixture'); const child = new EventEmitter(); child.connected = true; child.send = () => {}; child.kill = () => {}; children.push(child); return child; }, speech: { busy: () => false, stop: async () => true, whenIdle: async () => true } });
  return { dir, key: data => listener(data), hasListener: () => typeof listener === 'function', store, events, ctx, notices, shortcuts, children, start: () => events.session_start({}, ctx), close: async () => { await events.session_shutdown({}, ctx); for (const [k, v] of Object.entries(original)) if (v === undefined) delete process.env[k]; else process.env[k] = v; fs.rmSync(dir, { recursive: true, force: true }); } };
}

test('fresh isolated profile receives one actionable setup notice without effects', async () => {
  const f = await fixture();
  try {
    await f.start(); await f.start();
    assert.equal(f.notices.filter(n => n.includes('/voice-bridge config')).length, 1);
    assert.equal(fs.existsSync(f.store.file), false);
    assert.deepEqual(f.children, []);
  } finally { await f.close(); }
});

test('disabled directions and configured custom backends do not get reference setup advice', async () => {
  for (const values of [{ sttEnabled: false, ttsEnabled: false }, { sttAdapter: path.resolve('custom-stt.mjs'), ttsCommand: path.resolve('custom-tts.exe') }]) {
    const f = await fixture({ values });
    try { await f.start(); assert.equal(f.notices.some(n => n.includes('/voice-bridge config')), false); } finally { await f.close(); }
  }
});

test('present default assets do not trigger the hint', async () => {
  const f = await fixture();
  try {
    for (const relative of assets) {
      const file = path.join(f.dir, relative); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, 'fixture');
    }
    await f.start(); assert.equal(f.notices.some(n => n.includes('/voice-bridge config')), false);
  } finally { await f.close(); }
});

test('one missing default asset is enough; explicitly configured locations are left to doctor', async () => {
  for (const missing of assets) {
    const f = await fixture();
    try {
      for (const relative of assets.filter(name => name !== missing)) {
        const file = path.join(f.dir, relative);
        fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, 'fixture');
      }
      await f.start();
      assert.equal(f.notices.filter(n => n.includes('/voice-bridge config')).length, 1, missing);
    } finally { await f.close(); }
  }
  for (const values of [
    { sttModels: path.resolve('other-models'), kokoroDir: path.resolve('other-kokoro') },
    { ttsEnabled: false, sttModels: path.resolve('other-models') },
    { sttEnabled: false, kokoroDir: path.resolve('other-kokoro') },
  ]) {
    const f = await fixture({ values });
    try { await f.start(); assert.deepEqual(f.notices, []); } finally { await f.close(); }
  }
});

test('the startup hint never follows a link or probes a remote or unclassified drive', async t => {
  const { missingDefaultAssets } = await import('../spike/voice-diagnostics.mjs');
  const settings = { sttEnabled: true, ttsEnabled: true };
  const accessed = [];
  t.mock.method(fs, 'existsSync', file => { accessed.push(file); return false; });
  const filesystem = { lstatSync(file) {
    accessed.push(file);
    return { isSymbolicLink: () => true };
  } };
  for (const runtime of [String.raw`\\server\share\bridge`, String.raw`Z:\bridge`]) {
    const defaults = { runtime, models: path.win32.join(runtime, '.cache/stt/models'), kokoro: path.win32.join(runtime, '.cache/kokoro') };
    assert.equal(missingDefaultAssets(settings, defaults, filesystem, 'C:\\Windows'), false);
  }
  assert.deepEqual(accessed, []);
  const runtime = path.resolve('package'), cache = path.join(runtime, '.cache');
  const defaults = { runtime, models: path.join(cache, 'stt/models'), kokoro: path.join(cache, 'kokoro'), python: path.join(cache, 'kokoro/venv-py313/Scripts/python.exe') };
  assert.equal(missingDefaultAssets(settings, defaults, filesystem, path.parse(runtime).root), false);
  assert.deepEqual([...new Set(accessed)], [cache], 'a linked .cache is never traversed');
});

test('noninteractive starts do not show setup hints', async () => {
  for (const opts of [{ mode: 'rpc', hasUI: true }, { mode: 'json', hasUI: false }, { mode: 'tui', hasUI: false }]) {
    const f = await fixture(opts);
    try { await f.start(); assert.equal(f.notices.some(n => n.includes('/voice-bridge config')), false); } finally { await f.close(); }
  }
});

test('spawn failure gives the doctor command without leaking the underlying error', async () => {
  const f = await fixture({ spawnFailure: true });
  try {
    await f.start(); f.notices.length = 0; await f.shortcuts.f6(f.ctx);
    assert.equal(f.notices.length, 1);
    assert.match(f.notices[0], /\/voice-bridge doctor/);
    assert.doesNotMatch(f.notices[0], /fixture/);
  } finally { await f.close(); }
});

test('capture failure suggests doctor, but no-speech and cancellation do not', async () => {
  for (const outcome of ['failure', 'error', 'disconnect', 'cancel-disconnect', 'silence', 'cancel', 'stale']) {
    const f = await fixture();
    try {
      await f.start(); f.notices.length = 0; await f.shortcuts.f6(f.ctx);
      const child = f.children[0];
      if (!['error', 'disconnect'].includes(outcome)) {
        child.emit('message', { type: 'ready' }); child.emit('message', { type: 'recording' });
      }
      if (outcome === 'silence') {
        f.key('\x1b[18~'); child.emit('message', { type: 'processing', reason: 'manual' }); child.emit('message', { type: 'no-speech' });
      }
      if (outcome === 'cancel' || outcome === 'cancel-disconnect') f.key('\x1b');
      if (outcome === 'stale') f.ctx.sessionManager.getSessionId = () => 'different';
      if (outcome === 'error') child.emit('error', new Error('fixture'));
      if (outcome === 'disconnect' || outcome === 'cancel-disconnect' || outcome === 'error') child.emit('disconnect');
      child.emit('close', ['failure', 'error', 'disconnect', 'stale'].includes(outcome) ? 1 : 0, null);
      if (outcome === 'silence') assert.deepEqual(f.notices, ['No speech detected.']);
      if (outcome.startsWith('cancel')) assert.deepEqual(f.notices, ['Dictation cancelled.']);
      assert.equal(f.notices.filter(n => n.includes('/voice-bridge doctor')).length, ['failure', 'error', 'disconnect'].includes(outcome) ? 1 : 0, outcome);
    } finally { await f.close(); }
  }
});

test('a failing hint check stays silent and keeps terminal controls', async () => {
  // The hint is advisory: an unexpected failure must not abort session_start
  // before F7/Esc are registered. A non-string runtime makes path parsing throw.
  const f = await fixture({ hintDefaults: { runtime: 42 } });
  try {
    await f.start();
    assert.equal(f.notices.some(n => n.includes('/voice-bridge config')), false);
    assert.equal(f.hasListener(), true, 'terminal input handler must be registered');
    await f.shortcuts.f6(f.ctx); assert.equal(f.children.length, 1);
    f.key('\x1b'); f.children[0].emit('close', 0, null);
    assert.deepEqual(f.notices, ['Dictation cancelled.']);
  } finally { await f.close(); }
});
