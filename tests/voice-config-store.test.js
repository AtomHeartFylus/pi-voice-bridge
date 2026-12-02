const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

async function fixture(t) {
  const { createVoiceSettingsStore, resolveVoiceSettings } = await import('../spike/voice-settings.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-config-store-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { store: createVoiceSettingsStore({ file: path.join(dir, 'voice-bridge.json') }), resolveVoiceSettings };
}

test('setup persistence validates the merged effective configuration under its exclusive lock', async t => {
  const { store, resolveVoiceSettings } = await fixture(t);
  store.update({ ttsCommand: process.execPath, ttsArgs: ['adapter.mjs'] });
  const before = fs.readFileSync(store.file, 'utf8');
  let checked = false;
  assert.throws(() => store.update({ ttsCommand: null }, { validateEffective: values => {
    checked = true;
    assert.equal(fs.existsSync(store.file + '.lock'), true);
    resolveVoiceSettings({ stored: values, env: {} });
  } }), /ttsArgs requires ttsCommand/);
  assert.equal(checked, true);
  assert.equal(fs.readFileSync(store.file, 'utf8'), before);
  assert.equal(fs.existsSync(store.file + '.lock'), false);
});

test('setup rejects a changed selected value without overwriting a concurrent edit', async t => {
  const { store } = await fixture(t);
  const expected = store.update({ ttsEnabled: true, autoSend: false });
  store.update({ ttsEnabled: false });
  assert.throws(() => store.update({ ttsEnabled: true }, { expected }), /settings changed/i);
  assert.deepEqual(store.read(), { ttsEnabled: false, autoSend: false });
  assert.equal(fs.existsSync(store.file + '.lock'), false);
});

test('disabled TTS may retain draft argv, but enabling it still requires a selected command', async () => {
  const { resolveVoiceSettings, buildVoiceRuntimeEnv } = await import('../spike/voice-settings.mjs');
  const { runtimeConfig } = await import('../spike/runtime-config.mjs');
  const stored = { sttEnabled: true, ttsEnabled: false, ttsArgs: ['--draft'] };
  const settings = resolveVoiceSettings({ stored, env: {} });
  assert.deepEqual(settings.ttsArgs, ['--draft']);
  const env = buildVoiceRuntimeEnv(settings, { PI_VOICE_TTS_ARGS: '["--stale"]' });
  assert.equal(env.PI_VOICE_TTS_ARGS, undefined);
  assert.doesNotThrow(() => runtimeConfig(env));
  assert.throws(() => resolveVoiceSettings({ stored: { ...stored, ttsEnabled: true }, env: {} }), /ttsArgs requires ttsCommand/);
});

test('setup preserves unrelated concurrent settings while atomically applying the approved patch', async t => {
  const { store, resolveVoiceSettings } = await fixture(t);
  const expected = store.update({ autoSend: false });
  store.update({ busySteering: true });
  const saved = store.update({ ttsEnabled: false }, { expected, validateEffective: values => resolveVoiceSettings({ stored: values, env: {} }) });
  assert.deepEqual(saved, { autoSend: false, busySteering: true, ttsEnabled: false });
  assert.deepEqual(store.read(), saved);
});
