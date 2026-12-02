const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const manifest = require('../package.json');

test('npm package declares the Pi entrypoint and ships wizard, setup contracts and artwork', () => {
  assert.notEqual(manifest.private, true, 'npm preparation must remove the publication blocker (not publish)');
  assert.deepEqual(manifest.pi.extensions, ['./voice-review.ts']);
  assert.ok(manifest.keywords.includes('pi-package'));
  assert.equal(new Set(manifest.files).size, manifest.files.length, 'The package allowlist must not contain duplicate entries');
  for (const name of ['spike/voice-config-ui.mjs', 'spike/voice-setup.mjs', 'spike/voice-setup-process.mjs', 'docs/configuration.md', 'assets/banner.png', 'resources/pronunciation/README.md']) {
    assert.ok(manifest.files.includes(name), `${name} must be explicitly shipped`);
  }
  for (const name of ['@earendil-works/pi-coding-agent', '@earendil-works/pi-tui']) {
    assert.equal(manifest.peerDependencies[name], '*');
    assert.equal(manifest.dependencies?.[name], undefined);
  }
});

test('installing the bridge has no install lifecycle, bundled engines or machine configuration', () => {
  for (const name of ['preinstall', 'install', 'postinstall', 'prepare', 'prepublishOnly']) assert.equal(manifest.scripts?.[name], undefined);
  assert.equal(manifest.bundledDependencies, undefined);
  assert.equal(manifest.bundleDependencies, undefined);
  for (const item of manifest.files) assert.doesNotMatch(item, /^(?:\.cache|\.local-test|node_modules|dist|\.pi)(?:\/|$)|\.(?:wav|dll|exe|onnx|gguf|bin)$/i);
  assert.equal(manifest.engines.node, '>=24');
  assert.ok(fs.existsSync(path.resolve('LICENSE')));
});
