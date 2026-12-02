const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

test('custom/custom and both mixed reference selections require only selected static assets', async () => {
  const { checkVoiceConfiguration, REFERENCE_MODEL_PINS } = await import('../spike/voice-diagnostics.mjs');
  for (const [customStt, customTts] of [[true, true], [true, false], [false, true]]) {
    const c = { runtime: path.resolve('absent-stt-runtime'), models: path.resolve('absent-stt-models'), kokoro: path.resolve('absent-kokoro'), python: path.resolve('absent-python.exe'), controlHost: path.resolve('absent-control.exe'), ...(customStt ? { sttAdapter: path.resolve('custom-stt.mjs') } : {}), ...(customTts ? { ttsCommand: path.resolve('custom-tts.exe'), ttsArgs: ['literal argument'] } : {}) };
    const expected = new Set(customStt ? [c.sttAdapter] : [path.join(c.runtime, 'node_modules/transcribe-cpp/dist/index.js'), path.join(c.runtime, 'node_modules/@transcribe-cpp/win32-x64-cpu-vulkan/transcribe.dll'), path.join(c.models, 'whisper-medium-Q8_0.gguf'), path.join(c.models, 'silero-vad-v6.2-F32.gguf')]);
    for (const file of customTts ? [c.ttsCommand] : [c.python, path.join(c.kokoro, 'models/kokoro-v1.0.onnx'), path.join(c.kokoro, 'models/voices-v1.0.bin')]) expected.add(file);
    const pins = Object.fromEntries([...REFERENCE_MODEL_PINS.stt, ...REFERENCE_MODEL_PINS.tts].map(([name, size, hash]) => [name, { size, hash }]));
    const accessed = new Set(), modules = [];
    const result = await checkVoiceConfiguration(c, {}, {
      runtimeRequire: () => ({ resolve(name) { modules.push(name); } }),
      fs: { statSync(file) { accessed.add(file); if (!expected.has(file)) throw Error('Unselected asset accessed'); return { isFile: () => true, size: pins[path.basename(file)]?.size }; }, async *createReadStream(file) { assert.ok(expected.has(file)); yield path.basename(file); } },
      hashing: { createHash() { let name; return { update(value) { name = value; }, digest() { return pins[name].hash; } }; } },
    });
    assert.equal(result.ok, true, `${customStt}/${customTts}: ${result.errors.join('; ')}`);
    assert.deepEqual(accessed, expected); assert.deepEqual(modules, ['@handy-computer/recorder', 'koffi']);
    assert.equal(accessed.has(c.controlHost), false);
  }
});

test('invalid selected custom adapters fail explicitly without checking reference fallbacks', async () => {
  const { checkVoiceConfiguration } = await import('../spike/voice-diagnostics.mjs');
  const config = { runtime: path.resolve('no-runtime'), models: path.resolve('no-models'), kokoro: path.resolve('no-kokoro'), python: path.resolve('no-python.exe'), controlHost: path.resolve('no-control.exe'), sttAdapter: path.resolve('missing-stt.mjs'), ttsCommand: path.resolve('missing-tts.exe') };
  const accessed = [];
  const result = await checkVoiceConfiguration(config, {}, { runtimeRequire: () => ({ resolve() {} }), fs: { statSync(file) { accessed.push(file); throw Error('Missing selected adapter'); }, createReadStream() { assert.fail('No fallback model reads'); } } });
  assert.equal(result.ok, false); assert.deepEqual(accessed, [config.sttAdapter, config.ttsCommand]);
  assert.deepEqual(result.checks.filter(check => check.status === 'missing/invalid').map(check => check.code), ['stt.adapter', 'tts.adapter']);
});
