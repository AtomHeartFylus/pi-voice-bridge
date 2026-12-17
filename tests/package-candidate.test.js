'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const {
  parseSmokeArgs,
  readGitSource,
  sourcePaths,
  createCandidateManifest,
  validateCandidateManifest,
  readCandidateManifest,
  stageCandidateArchive,
  verifyInstalledPackage,
} = require('./package-candidate.cjs');

const abcSha256 = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
const hash = (data) => crypto.createHash('sha256').update(data).digest('hex');
function fixture(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'package-candidate-'));
  try { return fn(root); } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
function sourceFixture(root) {
  fs.writeFileSync(path.join(root, 'entry.mjs'), 'abc');
  fs.writeFileSync(path.join(root, 'README.md'), 'abc');
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'pi-voice-bridge', version: '0.1.2', files: ['entry.mjs'] }));
  return { name: 'pi-voice-bridge', version: '0.1.2', filename: 'fixture.tgz', files: ['README.md', 'entry.mjs', 'package.json'].map(name => ({ path: name, size: fs.statSync(path.join(root, name)).size })) };
}
function candidate(root) {
  const descriptor = sourceFixture(root);
  const archive = path.join(root, 'fixture.tgz');
  fs.writeFileSync(archive, 'abc');
  return { descriptor, archive, manifest: createCandidateManifest({ root, descriptor, archive, source: { revision: null, trackedDirty: null } }) };
}

test('Git source requires a valid revision and tracked status, with best-effort temporary fallback', () => {
  const root = path.resolve('source');
  for (const length of [40, 64]) for (const dirty of [false, true]) {
    const calls = [];
    const exec = (command, args, options) => { calls.push({ command, args, options }); return args.includes('rev-parse') ? 'a'.repeat(length) + '\n' : dirty ? ' M file\n' : ''; };
    assert.deepEqual(readGitSource({ root, git: path.resolve('git.exe'), exec, required: true }), { revision: 'a'.repeat(length), trackedDirty: dirty });
    assert.equal(calls.length, 2); assert.equal(calls[0].command, path.resolve('git.exe')); assert.equal(calls[0].options.cwd, root);
    assert.ok(calls[1].args.includes('--untracked-files=no'));
  }
  for (const exec of [() => { throw Error('missing'); }, () => 'bad-id', (_cmd, args) => { if (args.includes('rev-parse')) return 'a'.repeat(40); throw Error('status failed'); }]) {
    assert.throws(() => readGitSource({ root, exec, required: true }), /Git provenance/);
    assert.deepEqual(readGitSource({ root, exec }), { revision: null, trackedDirty: null });
  }
  for (const git of ['', 'relative']) {
    let calls = 0;
    const exec = (_command, args) => { calls++; return args.includes('rev-parse') ? 'a'.repeat(40) : ''; };
    assert.throws(() => readGitSource({ root, git, exec, required: true }), /Git provenance.*required.*absolute path/i);
    assert.equal(calls, 0);
    assert.deepEqual(readGitSource({ root, git, exec }), { revision: null, trackedDirty: null });
    assert.equal(calls, 0);
  }
});

test('parse smoke CLI modes and rejects malformed or conflicting arguments', () => {
  assert.deepEqual(parseSmokeArgs([]), { mode: 'temporary' });
  const candidateDir = path.resolve('candidate');
  assert.deepEqual(parseSmokeArgs(['--candidate-dir', candidateDir]), { mode: 'candidate', candidateDir });
  const tarball = path.resolve('fixture.tgz');
  const manifest = path.resolve('manifest.json');
  assert.deepEqual(parseSmokeArgs(['--tarball', tarball, '--manifest', manifest]), { mode: 'tarball', tarball, manifest });
  for (const args of [ ['--wat'], ['--candidate-dir', candidateDir, '--candidate-dir', candidateDir], ['--candidate-dir', 'relative'], ['--candidate-dir'], ['--tarball', tarball], ['--manifest', manifest], ['--tarball', 'relative', '--manifest', manifest], ['--tarball', tarball, '--manifest', manifest, '--candidate-dir', candidateDir] ]) {
    assert.throws(() => parseSmokeArgs(args));
  }
});

test('English setup probe is an explicit retained-archive replay, never a new pack', () => {
  const tarball = path.resolve('fixture.tgz'), manifest = path.resolve('manifest.json');
  const replay = ['--tarball', tarball, '--manifest', manifest];
  assert.deepEqual(parseSmokeArgs([...replay, '--english-setup']), { mode: 'tarball', tarball, manifest, englishSetup: true });
  assert.deepEqual(parseSmokeArgs(['--english-setup', ...replay]), { mode: 'tarball', tarball, manifest, englishSetup: true });
  for (const args of [
    ['--english-setup'], ['--english-setup', '--candidate-dir', path.resolve('candidate')],
    [...replay, '--english-setup', '--english-setup'], [...replay, '--english-setup', 'off'],
    ['--tarball', '--english-setup', tarball, '--manifest', manifest],
  ]) assert.throws(() => parseSmokeArgs(args), /Use:/);
});

test('sourcePaths returns sorted explicit files plus required metadata, rejects duplicate/unsafe paths', () => {
  const pkg = { files: ['z.mjs', 'entry.mjs'] };
  assert.deepEqual(sourcePaths(pkg), ['README.md', 'entry.mjs', 'package.json', 'z.mjs']);
  assert.throws(() => sourcePaths({ files: ['entry.mjs', 'entry.mjs'] }));
  for (const unsafe of ['../outside', '/absolute', 'a/../../b', 'a//b', 'a/../b', 'C:/outside', 'a\\b', '.cache/model.bin', 'node_modules/x/index.js', 'dist/out.tgz', 'native.dll']) assert.throws(() => sourcePaths({ files: [unsafe] }));
  assert.ok(!sourcePaths({ files: ['entry.mjs'] }).some((p) => /node_modules|\.git|cache/i.test(p)));
});

test('manifest records independently known artifact and file hashes with schema 1', () => fixture((root) => {
  const { manifest } = candidate(root);
  assert.equal(abcSha256, hash('abc'));
  assert.deepEqual(manifest, {
    schema: 1,
    package: { name: 'pi-voice-bridge', version: '0.1.2' },
    artifact: { filename: 'fixture.tgz', bytes: 3, sha256: abcSha256 },
    source: { revision: null, trackedDirty: null },
    files: {
      'README.md': { bytes: 3, sha256: abcSha256 },
      'entry.mjs': { bytes: 3, sha256: abcSha256 },
      'package.json': { bytes: Buffer.byteLength(fs.readFileSync(path.join(root, 'package.json'))), sha256: hash(fs.readFileSync(path.join(root, 'package.json'))) },
    },
  });
  assert.deepEqual(validateCandidateManifest(manifest), manifest);
}));

test('pack descriptor must contain exactly the approved source files without aliases or extras', () => fixture((root) => {
  const { descriptor, archive } = candidate(root);
  for (const files of [descriptor.files.slice(1), [...descriptor.files, descriptor.files[0]], [...descriptor.files, { path: 'unexpected.mjs', size: 3 }], [...descriptor.files, { path: 'ENTRY.MJS', size: 3 }]]) {
    assert.throws(() => createCandidateManifest({ root, descriptor: { ...descriptor, files }, archive }));
  }
  assert.throws(() => createCandidateManifest({ root, descriptor: { ...descriptor, filename: '../outside.tgz' }, archive }));
  assert.throws(() => createCandidateManifest({ root, descriptor: { ...descriptor, name: 'wrong-project' }, archive }));
}));

test('manifest reader bounds JSON and rejects invalid schema, encoding or fields', () => fixture((root) => {
  const { manifest } = candidate(root);
  const file = path.join(root, 'manifest.json');
  fs.writeFileSync(file, JSON.stringify(manifest));
  assert.deepEqual(readCandidateManifest(file), manifest);
  for (const bad of ['{', JSON.stringify({ ...manifest, schema: 2 }), JSON.stringify({ ...manifest, artifact: { ...manifest.artifact, sha256: 'not-a-sha256' } })]) {
    fs.writeFileSync(file, bad);
    assert.throws(() => readCandidateManifest(file));
  }
  fs.writeFileSync(file, Buffer.from([0xff, 0xfe]));
  assert.throws(() => readCandidateManifest(file), /Invalid candidate manifest JSON or UTF-8/);
  const escaped = { ...manifest, files: { ...manifest.files, '../outside': { bytes: 3, sha256: abcSha256 } } };
  assert.throws(() => validateCandidateManifest(escaped));
  assert.throws(() => validateCandidateManifest({ ...manifest, artifact: { ...manifest.artifact, bytes: 32 * 1024 * 1024 + 1 } }));
  fs.writeFileSync(file, ' '.repeat(1024 * 1024 + 1));
  assert.throws(() => readCandidateManifest(file));
}));

test('archive staging copies bytes and rejects missing or tampered archive', () => fixture((root) => {
  const { archive, manifest } = candidate(root);
  const owned = path.join(root, 'owned');
  const staged = stageCandidateArchive(archive, manifest, owned);
  assert.ok(path.isAbsolute(staged));
  assert.equal(fs.readFileSync(staged, 'utf8'), 'abc');
  const wrongDigest = { ...manifest, artifact: { ...manifest.artifact, sha256: '0'.repeat(64) } };
  assert.deepEqual(validateCandidateManifest(wrongDigest), wrongDigest, 'A well-formed digest is not authenticated until paired with actual archive bytes');
  assert.throws(() => stageCandidateArchive(archive, wrongDigest, path.join(root, 'digest-mismatch')));
  const wrongSize = { ...manifest, artifact: { ...manifest.artifact, bytes: 4 } };
  assert.throws(() => stageCandidateArchive(archive, wrongSize, path.join(root, 'size-mismatch')));
  assert.throws(() => stageCandidateArchive(path.join(root, 'missing.tgz'), manifest, path.join(root, 'missing-owned')));
  fs.writeFileSync(archive, 'abd');
  assert.throws(() => stageCandidateArchive(archive, manifest, path.join(root, 'tampered-owned')));
}));

test('installed package must have exactly the recorded files and contents', () => fixture((root) => {
  const { manifest } = candidate(root);
  const installed = path.join(root, 'installed');
  fs.mkdirSync(installed);
  for (const name of Object.keys(manifest.files)) fs.copyFileSync(path.join(root, name), path.join(installed, name));
  assert.equal(verifyInstalledPackage(installed, manifest), true);
  fs.unlinkSync(path.join(installed, 'entry.mjs'));
  assert.throws(() => verifyInstalledPackage(installed, manifest));
  fs.copyFileSync(path.join(root, 'entry.mjs'), path.join(installed, 'entry.mjs'));
  fs.writeFileSync(path.join(installed, 'extra'), 'x');
  assert.throws(() => verifyInstalledPackage(installed, manifest));
  fs.unlinkSync(path.join(installed, 'extra'));
  fs.writeFileSync(path.join(installed, 'entry.mjs'), 'abd');
  assert.throws(() => verifyInstalledPackage(installed, manifest));
}));

test('manifest creation rejects a source path symlink escaping its root', () => fixture((root) => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'package-candidate-outside-'));
  try {
    fs.writeFileSync(path.join(outside, 'external'), 'abc');
    fs.symlinkSync(outside, path.join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
    fs.writeFileSync(path.join(root, 'README.md'), 'abc');
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'pi-voice-bridge', version: '0.1.2', files: ['linked/external'] }));
    const archive = path.join(root, 'fixture.tgz'); fs.writeFileSync(archive, 'abc');
    const descriptor = { name: 'pi-voice-bridge', version: '0.1.2', filename: 'fixture.tgz', files: ['README.md', 'linked/external', 'package.json'].map(name => ({ path: name, size: fs.statSync(path.join(root, name)).size })) };
    assert.throws(() => createCandidateManifest({ root, descriptor, archive, source: { revision: null, trackedDirty: null } }), /source|contain|escape|symbolic/i);
    fs.rmSync(path.join(root, 'linked'), { recursive: true, force: true });
  } finally { fs.rmSync(outside, { recursive: true, force: true }); }
}));
