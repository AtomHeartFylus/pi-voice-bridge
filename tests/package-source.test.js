const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const manifest = require(path.join(root, 'package.json'));

test('every explicit npm allowlist entry exists as a regular source file', () => {
  // npm pack can silently omit a missing explicit entry. Catch an incomplete
  // source snapshot before packaging, without depending on a Git index or host.
  for (const name of manifest.files) {
    assert.equal(typeof name, 'string');
    assert.ok(name && !path.posix.isAbsolute(name) && !path.win32.isAbsolute(name), name);
    assert.equal(path.posix.normalize(name), name, name);
    assert.ok(!name.includes('\\') && !name.startsWith('../') && !/[?*\[\]{}]/u.test(name), name);
    const file = path.join(root, name);
    assert.ok(fs.existsSync(file), `Declared package file is missing: ${name}`);
    assert.ok(fs.lstatSync(file).isFile(), `Declared package entry is not a regular file: ${name}`);
  }
});

test('ordinary long-reply segmentation is present in the distributable source snapshot', () => {
  assert.ok(manifest.files.includes('spike/speech-segments.mjs'));
  const entry = fs.readFileSync(path.join(root, 'voice-review.ts'), 'utf8');
  assert.match(entry, /from ['"]\.\/spike\/speech-segments\.mjs['"]/u);
});

test('native voice activity renderer is included in the distributable source snapshot', () => {
  assert.ok(manifest.files.includes('spike/voice-activity-widget.mjs'));
  const entry = fs.readFileSync(path.join(root, 'voice-review.ts'), 'utf8');
  assert.match(entry, /from ['"]\.\/spike\/voice-activity-widget\.mjs['"]/u);
});

test('generic reader, scope guards, workflow and README demo assets are distributed', () => {
  for (const name of ['spike/voice-context.mjs', 'spike/final-reader.mjs', 'spike/final-collector.mjs', 'spike/final-queue-policy.mjs',
    'docs/voice-workflow.md', 'assets/demos/voice-input.gif', 'assets/demos/voice-reply.gif']) {
    assert.ok(manifest.files.includes(name), `${name} must be shipped`);
  }
  for (const name of ['spike/exocom-voice.mjs', 'spike/native-completion.mjs', 'spike/orchestrator-reader.mjs', 'spike/orchestrator-finals.mjs']) {
    assert.equal(manifest.files.includes(name), false, `${name} is not a public runtime dependency`);
  }
});

test('package metadata identifies the repository and ships its safety and contribution guides', () => {
  assert.deepEqual(manifest.repository, { type: 'git', url: 'git+https://github.com/AtomHeartFylus/pi-voice-bridge.git' });
  assert.equal(manifest.homepage, 'https://github.com/AtomHeartFylus/pi-voice-bridge#readme');
  assert.equal(manifest.bugs?.url, 'https://github.com/AtomHeartFylus/pi-voice-bridge/issues');
  for (const name of ['SECURITY.md', 'CONTRIBUTING.md', 'CHANGELOG.md']) {
    assert.ok(manifest.files.includes(name), `${name} must remain available inside the package`);
    assert.ok(fs.statSync(path.join(root, name)).isFile());
  }
});
