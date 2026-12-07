const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { sourcePaths } = require('./package-candidate.cjs');
const root = path.resolve(__dirname, '..');
const manifest = require(path.join(root, 'package.json'));
const binaryAssets = new Set(['assets/banner.png', 'assets/demos/voice-input.gif', 'assets/demos/voice-reply.gif']);

test('checkout policy enforces LF for text and preserves binary preview assets', () => {
  const policy = fs.readFileSync(path.join(root, '.gitattributes'), 'utf8');
  const rules = policy.split(/\r?\n/u).map(line => line.trim()).filter(line => line && !line.startsWith('#'));
  assert.deepEqual(rules, ['* text=auto eol=lf', 'assets/banner.png binary', 'assets/demos/*.gif binary']);
});

function assertTextFilesLF(root, manifest) {
  assert.ok(manifest.files.includes('assets/banner.png'), 'binary exception must be an allowlisted asset');
  const offenders = sourcePaths(manifest).filter(name => !binaryAssets.has(name))
    .filter(name => fs.readFileSync(path.join(root, name)).includes(0x0d));
  assert.deepEqual(offenders, [], `CR bytes in npm allowlist text: ${offenders.join(', ')}`);
}

test('text npm allowlist files contain no carriage returns', () => {
  assertTextFilesLF(root, manifest);
});

function fixture(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'checkout-policy-'));
  try {
    const pkg = { files: ['main.txt', ...binaryAssets] };
    fs.mkdirSync(path.join(dir, 'assets/demos'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'main.txt'), 'text\n');
    for (const asset of binaryAssets) fs.writeFileSync(path.join(dir, asset), Buffer.from([0x89, 0x0d, 0x00]));
    fs.writeFileSync(path.join(dir, 'README.md'), 'readme\n');
    fs.writeFileSync(path.join(dir, 'package.json'), '{"files":[]}\n');
    assert.doesNotThrow(() => assertTextFilesLF(dir, pkg));
    fn(dir, pkg);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('text npm allowlist still rejects CRLF in an ordinary allowlisted file', () => fixture((dir, pkg) => {
  fs.writeFileSync(path.join(dir, 'main.txt'), 'text\r\n');
  assert.throws(() => assertTextFilesLF(dir, pkg), /main\.txt/);
}));

test('text npm allowlist rejects CRLF in automatically included README.md', () => fixture((dir, pkg) => {
  fs.writeFileSync(path.join(dir, 'README.md'), 'readme\r\n');
  assert.throws(() => assertTextFilesLF(dir, pkg), /README\.md/);
}));

test('text npm allowlist rejects CRLF in automatically included package.json', () => fixture((dir, pkg) => {
  fs.writeFileSync(path.join(dir, 'package.json'), '{"files":[]}\r\n');
  assert.throws(() => assertTextFilesLF(dir, pkg), /package\.json/);
}));
