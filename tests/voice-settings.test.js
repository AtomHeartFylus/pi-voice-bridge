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
