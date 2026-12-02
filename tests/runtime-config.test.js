const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

test('runtime configuration defaults and absolute overrides', async () => {
  const { root, runtimeConfig, runtimeRequire } = await import('../spike/runtime-config.mjs');
  assert.equal(runtimeConfig({}).runtime, root);
  const custom = path.resolve('custom-runtime');
  const c = runtimeConfig({ PI_VOICE_STT_RUNTIME: custom, PI_VOICE_KOKORO_DIR: custom });
  assert.equal(c.runtime, custom);
  assert.equal(c.python, path.join(custom, 'venv-py313/Scripts/python.exe'));
  assert.throws(() => runtimeConfig({ PI_VOICE_STT_MODELS: 'relative' }), /absolute/);
  assert.throws(() => runtimeRequire({ PI_VOICE_STT_RUNTIME: custom }), /Configured runtime must be an existing directory/);
});

test('runtime resolution canonicalizes aliases and rejects escapes', async (t) => {
  const { runtimeRequire } = await import('../spike/runtime-config.mjs');
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-runtime-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const base = path.join(temp, 'runtime');
  const modules = path.join(base, 'node_modules');
  const outside = path.join(temp, 'outside');
  fs.mkdirSync(modules, { recursive: true });
  fs.mkdirSync(outside);
  const fixture = dir => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, 'index.js'), 'module.exports = 1;\n'); };
  fixture(path.join(modules, 'inside'));
  fixture(path.join(outside, 'escape'));
  fixture(path.join(temp, 'node_modules', 'fallback'));
  const link = (target, name) => fs.symlinkSync(target, name, process.platform === 'win32' ? 'junction' : 'dir');
  const alias = path.join(temp, 'alias');
  link(base, alias);
  link(path.join(outside, 'escape'), path.join(modules, 'escape'));
  const resolve = runtimeRequire({ PI_VOICE_STT_RUNTIME: alias }).resolve;
  assert.equal(resolve('inside'), fs.realpathSync(path.join(modules, 'inside', 'index.js')));
  assert.throws(() => resolve('escape'), /Package outside configured runtime/);
  assert.throws(() => resolve('fallback'), /Package outside configured runtime/);
  assert.throws(() => runtimeRequire({ PI_VOICE_STT_RUNTIME: path.join(temp, 'missing') }), /Configured runtime must be an existing directory/);
  const empty = path.join(temp, 'empty');
  fs.mkdirSync(empty);
  assert.throws(() => runtimeRequire({ PI_VOICE_STT_RUNTIME: empty }), /Configured runtime node_modules must be an existing directory/);
});
