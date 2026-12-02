const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const load = () => import('../spike/voice-diagnostics.mjs');
const config = () => ({ runtime: path.resolve('unused-runtime'), models: path.resolve('unused-models'), kokoro: path.resolve('unused-kokoro'), python: path.resolve('unused-python.exe'), controlHost: path.resolve('unused-host.exe'), sttAdapter: path.resolve('static-stt.js'), ttsCommand: path.resolve('static-tts.exe') });

test('direction selection preserves the invariant that disabled assets are never accessed', async () => {
  const { checkVoiceConfiguration } = await load();
  for (const sttEnabled of [false, true]) for (const ttsEnabled of [false, true]) {
    const c = config(), files = [], modules = [];
    const result = await checkVoiceConfiguration(c, { sttEnabled, ttsEnabled }, {
      fs: { statSync: file => { files.push(file); return { isFile: () => true }; }, createReadStream() { assert.fail('no reference model access'); } },
      runtimeRequire: env => { assert.deepEqual(env, { PI_VOICE_STT_RUNTIME: c.runtime }); return { resolve: name => modules.push(name) }; },
    });
    assert.equal(result.ok, true);
    assert.deepEqual(files, [...(sttEnabled ? [c.sttAdapter] : []), ...(ttsEnabled ? [c.ttsCommand] : [])]);
    assert.deepEqual(modules, sttEnabled ? ['@handy-computer/recorder', 'koffi'] : []);
    assert.equal(result.checks.find(check => check.code === 'stt')?.status, sttEnabled ? undefined : 'not-required');
    assert.equal(result.checks.find(check => check.code === 'tts')?.status, ttsEnabled ? undefined : 'not-required');
    assert.match(result.notes.join(' '), /no inference.*audio/i);
    assert.equal(result.checks.every(check => ['ok', 'missing/invalid', 'not-required', 'not-checked'].includes(check.status)), true);
  }
});

test('provided dormant schema is still validated while relationship is enforced on activation', async () => {
  const { checkVoiceConfiguration } = await load();
  const c = config(); delete c.ttsCommand; c.ttsArgs = ['--draft'];
  assert.equal((await checkVoiceConfiguration(c, { sttEnabled: false, ttsEnabled: false })).ok, true);
  assert.equal((await checkVoiceConfiguration(c, { sttEnabled: false, ttsEnabled: true })).ok, false);
  for (const patch of [{ ttsArgs: [null] }, { ttsOptions: { nested: Infinity } }, { sttAdapter: 'relative' }, { python: 'relative' }]) {
    const result = await checkVoiceConfiguration({ ...config(), ...patch }, { sttEnabled: false, ttsEnabled: false });
    assert.equal(result.ok, false, JSON.stringify(patch));
    assert.equal(result.checks[0].code, 'configuration.schema');
  }
});

test('raw filesystem/module errors cannot disclose adapter option sentinels', async () => {
  const { checkVoiceConfiguration } = await load();
  const sentinel = 'PRIVATE_OPTIONS_SENTINEL';
  const result = await checkVoiceConfiguration({ ...config(), ttsOptions: { token: sentinel } }, {}, {
    fs: { statSync() { throw Error(sentinel); } }, runtimeRequire() { throw Error(sentinel); },
  });
  assert.equal(result.ok, false);
  assert.doesNotMatch(JSON.stringify(result), new RegExp(sentinel));
  assert.ok(result.checks.every(check => typeof check.code === 'string' && check.code.length < 80));
});

test('reference checks compare expected size/hash and reject non-files before hashing', async () => {
  const { checkVoiceConfiguration, REFERENCE_MODEL_PINS } = await load();
  for (const mode of ['ok', 'size', 'hash', 'directory']) {
    const c = config(); delete c.sttAdapter; let hashed = 0;
    const pins = Object.fromEntries(REFERENCE_MODEL_PINS.stt.map(([name, size, hash]) => [name, { size, hash }]));
    const result = await checkVoiceConfiguration(c, { ttsEnabled: false }, {
      runtimeRequire: () => ({ resolve() {} }),
      fs: { statSync(file) { const pin = pins[path.basename(file)]; return { isFile: () => !pin || mode !== 'directory', size: mode === 'size' && pin ? 1 : pin?.size }; }, async *createReadStream(file) { yield path.basename(file); } },
      hashing: { createHash() { let name; hashed++; return { update(chunk) { name = chunk; }, digest() { return mode === 'hash' ? '0'.repeat(64) : pins[name].hash; } }; } },
    });
    assert.equal(result.ok, mode === 'ok', mode);
    assert.equal(hashed, mode === 'size' || mode === 'directory' ? 0 : 2);
    if (mode === 'hash') assert.match(result.errors.join(' '), /sha256 mismatch/i);
  }
});

test('aborted checks stop before resource access', async () => {
  const { checkVoiceConfiguration } = await load(); const controller = new AbortController(); controller.abort();
  const result = await checkVoiceConfiguration(config(), { signal: controller.signal }, { fs: { statSync() { assert.fail('resource access after abort'); } }, runtimeRequire() { assert.fail('module resolve after abort'); } });
  assert.equal(result.ok, false); assert.match(result.errors.join(' '), /abort/i);
});
