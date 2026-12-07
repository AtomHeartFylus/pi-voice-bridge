const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const api = import('../spike/voice-settings.mjs');
function fixture(t) { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-settings-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return path.join(dir, 'settings.json'); }
test('missing, roundtrip, deletion and independent writers', async t => {
  const { createVoiceSettingsStore, resolveVoiceSettings } = await api;
  const file = fixture(t), a = createVoiceSettingsStore({ file }), b = createVoiceSettingsStore({ file });
  assert.deepEqual(a.read(), {}); assert.equal(fs.existsSync(file), false);
  a.update({ sttEnabled: false, maxSeconds: 1 });
  b.update({ readerEnabled: true });
  assert.deepEqual(a.read(), { sttEnabled: false, maxSeconds: 1, readerEnabled: true });
  assert.equal(resolveVoiceSettings({ stored: a.read(), legacy: { sttEnabled: true }, env: {} }).sttEnabled, false);
  a.update({ sttEnabled: null, maxSeconds: 300 });
  assert.deepEqual(b.read(), { maxSeconds: 300, readerEnabled: true });
});
test('exclusive lock fails visibly without touching foreign lock', async t => {
  const { createVoiceSettingsStore } = await api; const file = fixture(t), store = createVoiceSettingsStore({ file });
  fs.writeFileSync(file + '.lock', 'other'); assert.throws(() => store.update({ autoSend: true }), { code: 'EEXIST' });
  assert.equal(fs.readFileSync(file + '.lock', 'utf8'), 'other'); assert.equal(fs.existsSync(file), false);
});
test('strict schema, malformed, oversize and invalid patch preserve original', async t => {
  const { createVoiceSettingsStore, resolveVoiceSettings } = await api; const file = fixture(t), store = createVoiceSettingsStore({ file });
  for (const contents of ['{', JSON.stringify({ version: 2, values: {} }), JSON.stringify({ version: 1, values: {}, extra: 1 }), JSON.stringify({ version: 1, values: { autoSend: null } }), JSON.stringify({ version: 1, values: { unknown: true } }), 'x'.repeat(65537)]) {
    fs.writeFileSync(file, contents); assert.throws(() => store.read()); assert.throws(() => store.update({ autoSend: true })); assert.equal(fs.readFileSync(file, 'utf8'), contents); assert.equal(fs.existsSync(file + '.lock'), false);
  }
  for (const patch of [{ maxSeconds: 0 }, { maxSeconds: 301 }, { maxSeconds: 1.5 }, { autoSend: 1 }, { python: '' }, { python: 'relative' }, { bogus: true }]) assert.throws(() => store.update(patch));
  assert.throws(() => resolveVoiceSettings({ legacy: { autoSend: 'true' }, env: {} }));
  assert.throws(() => resolveVoiceSettings({ env: { PI_VOICE_PYTHON: 'relative' } }));
  assert.equal(resolveVoiceSettings({ stored: { python: path.resolve('chosen-python') }, env: { PI_VOICE_PYTHON: 'relative' } }).python, path.resolve('chosen-python'));
});
test('atomic rename failure retains original and cleans own artifacts', async t => {
  const { createVoiceSettingsStore } = await api; const file = fixture(t), store = createVoiceSettingsStore({ file });
  store.update({ autoSend: false }); const original = fs.readFileSync(file, 'utf8');
  const rename = fs.renameSync; fs.renameSync = () => { throw new Error('injected rename failure'); };
  try { assert.throws(() => store.update({ autoSend: true }), /injected/); } finally { fs.renameSync = rename; }
  assert.equal(fs.readFileSync(file, 'utf8'), original); assert.deepEqual(fs.readdirSync(path.dirname(file)), ['settings.json']);
});
test('malformed persisted data has safe typed errors without parser excerpts and is preserved', async t => {
  const { createVoiceSettingsStore } = await api; const file = fixture(t), store = createVoiceSettingsStore({ file });
  const cases = [Buffer.from('C7SECRET'), Buffer.from(JSON.stringify({ version: 1, values: { C7SECRET: true } })), Buffer.from([0xc3, 0x28])];
  for (const data of cases) {
    fs.writeFileSync(file, data);
    for (const action of [() => store.read(), () => store.update({ autoSend: true })]) {
      let error; try { action(); } catch (caught) { error = caught; }
      assert.ok(error, 'Malformed data must not be accepted or reset');
      assert.doesNotMatch(`${error.message}\n${error.stack}`, /C7SECRET/);
      assert.match(error.code, /^VOICE_SETTINGS_(FORMAT|SCHEMA)$/);
      assert.equal(error.cause, undefined, 'No hidden raw parser cause may retain private input');
      assert.deepEqual(fs.readFileSync(file), data);
      assert.equal(fs.existsSync(file + '.lock'), false);
    }
  }
});

test('absolute paths and environment copy', async t => {
  const { createVoiceSettingsStore, resolveVoiceSettings, buildVoiceRuntimeEnv } = await api; const file = fixture(t), store = createVoiceSettingsStore({ file });
  const p = path.resolve(path.dirname(file), 'runtime'); store.update({ sttRuntime: p, python: p }); assert.equal(store.read().python, p);
  const base = { PI_VOICE_STT_MODELS: p, OTHER: 'keep' }, before = { ...base };
  assert.equal(resolveVoiceSettings({ stored: store.read(), env: { PI_VOICE_STT_RUNTIME: 'invalid-relative', PI_VOICE_PYTHON: '' } }).sttRuntime, p);
  assert.throws(() => resolveVoiceSettings({ env: { PI_VOICE_STT_RUNTIME: 'invalid-relative' } }));
  const settings = resolveVoiceSettings({ stored: store.read(), env: {} }); const result = buildVoiceRuntimeEnv(settings, base);
  assert.deepEqual(base, before); assert.notEqual(result, base); assert.equal(result.PI_VOICE_STT_RUNTIME, p); assert.equal(result.PI_VOICE_STT_MODELS, p); assert.equal(result.OTHER, 'keep');
});

// Generic modes: finalReaderEnabled/remoteControlEnabled are the only effective mode keys.
// Version-1 readerEnabled/orchestratorEnabled stay storable but INERT (never effective, never translated).
const LEGACY = ['readerEnabled', 'orchestratorEnabled'], MODES = ['finalReaderEnabled', 'remoteControlEnabled'];
test('generic mode defaults are OFF and legacy keys are not effective defaults', async () => {
  const { VOICE_DEFAULTS, resolveVoiceSettings } = await api;
  assert.equal(VOICE_DEFAULTS.finalReaderEnabled, false); assert.equal(VOICE_DEFAULTS.remoteControlEnabled, false);
  for (const key of LEGACY) assert.ok(!Object.hasOwn(VOICE_DEFAULTS, key), key);
  const effective = resolveVoiceSettings({ env: {} });
  for (const key of LEGACY) assert.ok(!Object.hasOwn(effective, key), key);
  assert.deepEqual([effective.finalReaderEnabled, effective.remoteControlEnabled], [false, false]);
});
test('stored legacy true is accepted but inert; unrelated preferences are preserved', async t => {
  const { createVoiceSettingsStore, resolveVoiceSettings } = await api; const file = fixture(t), store = createVoiceSettingsStore({ file });
  const values = { readerEnabled: true, orchestratorEnabled: true, autoSend: true, busySteering: true, maxSeconds: 7, ttsEnabled: true };
  fs.writeFileSync(file, JSON.stringify({ version: 1, values }));
  assert.deepEqual(store.read(), values);
  const effective = resolveVoiceSettings({ stored: store.read(), env: {} });
  for (const key of LEGACY) assert.ok(!Object.hasOwn(effective, key), `${key} must not be effective`);
  assert.deepEqual([effective.finalReaderEnabled, effective.remoteControlEnabled], [false, false]);
  assert.deepEqual([effective.autoSend, effective.busySteering, effective.maxSeconds, effective.ttsEnabled], [true, true, 7, true]);
  const bootstrap = resolveVoiceSettings({ legacy: { readerEnabled: true, orchestratorEnabled: true, autoSend: true }, env: {} });
  for (const key of LEGACY) assert.ok(!Object.hasOwn(bootstrap, key), key);
  assert.deepEqual([bootstrap.finalReaderEnabled, bootstrap.remoteControlEnabled, bootstrap.autoSend], [false, false, true]);
});
test('legacy values are never copied or translated into the new keys, including on update', async t => {
  const { createVoiceSettingsStore, resolveVoiceSettings } = await api; const file = fixture(t), store = createVoiceSettingsStore({ file });
  store.update({ readerEnabled: true, orchestratorEnabled: true });
  store.update({ autoSend: true });
  assert.deepEqual(store.read(), { readerEnabled: true, orchestratorEnabled: true, autoSend: true });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { version: 1, values: { readerEnabled: true, orchestratorEnabled: true, autoSend: true } });
  store.update({ finalReaderEnabled: false });
  assert.deepEqual(store.read(), { readerEnabled: true, orchestratorEnabled: true, autoSend: true, finalReaderEnabled: false });
  store.update({ readerEnabled: null });
  assert.deepEqual(store.read(), { orchestratorEnabled: true, autoSend: true, finalReaderEnabled: false });
  assert.equal(resolveVoiceSettings({ stored: store.read(), env: {} }).remoteControlEnabled, false);
});
test('new generic modes are ordinary validated booleans with stored > bootstrap > default', async t => {
  const { createVoiceSettingsStore, resolveVoiceSettings, buildVoiceRuntimeEnv } = await api; const file = fixture(t), store = createVoiceSettingsStore({ file });
  for (const key of MODES) {
    assert.equal(resolveVoiceSettings({ env: {} })[key], false);
    assert.equal(resolveVoiceSettings({ legacy: { [key]: true }, env: {} })[key], true, 'bootstrap beats default');
    assert.equal(resolveVoiceSettings({ stored: { [key]: false }, legacy: { [key]: true }, env: {} })[key], false, 'saved OFF beats bootstrap ON');
    assert.equal(resolveVoiceSettings({ stored: { [key]: true }, legacy: { [key]: false }, env: {} })[key], true, 'saved ON beats bootstrap OFF');
    for (const bad of ['true', 1, 0, null, {}, []]) {
      assert.throws(() => resolveVoiceSettings({ stored: { [key]: bad }, env: {} }), undefined, `stored ${key}=${JSON.stringify(bad)}`);
      assert.throws(() => resolveVoiceSettings({ legacy: { [key]: bad }, env: {} }), undefined, `bootstrap ${key}=${JSON.stringify(bad)}`);
      if (bad !== null) assert.throws(() => store.update({ [key]: bad }), undefined, `update ${key}=${JSON.stringify(bad)}`);
    }
    assert.deepEqual(store.read(), {}, 'rejected values must not be written');
    store.update({ [key]: true }); assert.equal(store.read()[key], true);
    store.update({ [key]: null }); assert.ok(!Object.hasOwn(store.read(), key), 'explicit null removes');
  }
  const env = buildVoiceRuntimeEnv(resolveVoiceSettings({ stored: { readerEnabled: true, finalReaderEnabled: true }, env: {} }), { OTHER: 'keep' });
  assert.equal(env.OTHER, 'keep');
});
test('legacy keys keep type validation; look-alike and unrelated keys remain errors; nothing is written', async t => {
  const { createVoiceSettingsStore, resolveVoiceSettings } = await api; const file = fixture(t), store = createVoiceSettingsStore({ file });
  store.update({ autoSend: true }); const before = fs.readFileSync(file);
  for (const key of LEGACY) for (const bad of ['true', 1, null, [], {}]) {
    if (bad !== null) assert.throws(() => store.update({ [key]: bad }), undefined, `update ${key}`);
    assert.throws(() => resolveVoiceSettings({ stored: { [key]: bad }, env: {} }), undefined, `stored ${key}`);
    assert.throws(() => resolveVoiceSettings({ legacy: { [key]: bad }, env: {} }), undefined, `bootstrap ${key}`);
    const contents = JSON.stringify({ version: 1, values: { [key]: bad } });
    fs.writeFileSync(file, contents);
    assert.throws(() => store.read(), { code: 'VOICE_SETTINGS_SCHEMA' }); assert.throws(() => store.update({ autoSend: true }), { code: 'VOICE_SETTINGS_SCHEMA' });
    assert.equal(fs.readFileSync(file, 'utf8'), contents);
    fs.writeFileSync(file, before);
  }
  for (const key of ['orchestratorReader', 'voiceReader', 'finalReader', 'remoteControl', 'readerenabled', 'controlEnabled', 'voice-control', 'voice-reader']) {
    assert.throws(() => store.update({ [key]: true }), /unknown setting/, key);
    assert.throws(() => store.update({ [key]: null }), /unknown setting/, `${key} null`);
    assert.throws(() => resolveVoiceSettings({ stored: { [key]: true }, env: {} }), /unknown setting/);
    assert.throws(() => resolveVoiceSettings({ legacy: { [key]: true }, env: {} }), /unknown setting/);
    const contents = JSON.stringify({ version: 1, values: { [key]: true } }); fs.writeFileSync(file, contents);
    assert.throws(() => store.read(), { code: 'VOICE_SETTINGS_SCHEMA' }); assert.equal(fs.readFileSync(file, 'utf8'), contents);
    fs.writeFileSync(file, before);
  }
  assert.deepEqual(fs.readFileSync(file), before); assert.deepEqual(fs.readdirSync(path.dirname(file)), ['settings.json']);
});
test('reading and resolving legacy files never rewrites, migrates or creates sidecar files', async t => {
  const { createVoiceSettingsStore, resolveVoiceSettings } = await api; const file = fixture(t), store = createVoiceSettingsStore({ file });
  const original = Buffer.from('{"version":1,"values":{"readerEnabled":true,"orchestratorEnabled":true,"autoSend":true}}'); // intentionally unformatted
  fs.writeFileSync(file, original); const stat = fs.statSync(file);
  for (let i = 0; i < 2; i++) { resolveVoiceSettings({ stored: store.read(), env: {} }); }
  assert.deepEqual(fs.readFileSync(file), original); assert.equal(fs.statSync(file).mtimeMs, stat.mtimeMs);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['settings.json']);
});
test('independent writers merge generic and legacy keys; stale expectations never overwrite', async t => {
  const { createVoiceSettingsStore } = await api; const file = fixture(t), a = createVoiceSettingsStore({ file }), b = createVoiceSettingsStore({ file });
  a.update({ readerEnabled: true, autoSend: true });
  const preview = a.read();
  b.update({ finalReaderEnabled: true });
  a.update({ remoteControlEnabled: false });
  assert.deepEqual(b.read(), { readerEnabled: true, autoSend: true, finalReaderEnabled: true, remoteControlEnabled: false });
  const before = fs.readFileSync(file);
  assert.throws(() => a.update({ finalReaderEnabled: false }, { expected: preview }), /Settings changed since preview/);
  b.update({ readerEnabled: false });
  assert.throws(() => a.update({ readerEnabled: null }, { expected: preview }), /Settings changed since preview/);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).values.readerEnabled, false);
  assert.notDeepEqual(fs.readFileSync(file), before);
  a.update({ finalReaderEnabled: null, readerEnabled: null }, { expected: { finalReaderEnabled: true, readerEnabled: false } });
  assert.deepEqual(b.read(), { autoSend: true, remoteControlEnabled: false });
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['settings.json']);
});
