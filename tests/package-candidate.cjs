// Test-only candidate tooling. Consistency checks for reviewed project artifacts,
// not authenticity, signatures, or an untrusted archive sandbox.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const MAX_BYTES = 32 * 1024 * 1024, MAX_JSON = 1024 * 1024, MAX_FILES = 512;
const USAGE = 'Use: node tests/npm-package-smoke.mjs [--candidate-dir <absolute NEW directory> | --tarball <absolute archive> --manifest <absolute manifest> [--english-setup]]';
const absolute = value => typeof value === 'string' && path.isAbsolute(value) && !/[\x00-\x1f\x7f-\x9f]/.test(value);
function parseSmokeArgs(args) {
  const values = {};
  let englishSetup = false;
  for (let index = 0; index < args.length;) {
    const flag = args[index++];
    if (flag === '--english-setup' && !englishSetup) { englishSetup = true; continue; }
    const value = args[index++];
    if (!['--candidate-dir', '--tarball', '--manifest'].includes(flag) || Object.hasOwn(values, flag) || !absolute(value)) throw Error(USAGE);
    values[flag] = value;
  }
  if (!args.length) return { mode: 'temporary' };
  if (!englishSetup && values['--candidate-dir'] && Object.keys(values).length === 1) return { mode: 'candidate', candidateDir: values['--candidate-dir'] };
  if (values['--tarball'] && values['--manifest'] && Object.keys(values).length === 2) {
    const replay = { mode: 'tarball', tarball: values['--tarball'], manifest: values['--manifest'] };
    if (englishSetup) replay.englishSetup = true;
    return replay;
  }
  throw Error(USAGE);
}
function readGitSource({ root, git, exec = execFileSync, required = false }) {
  try {
    if (git !== undefined && !absolute(git)) throw Error('PI_VOICE_TEST_GIT must be an absolute path');
    const command = git === undefined ? 'git' : git;
    const options = { cwd: root, encoding: 'utf8', timeout: 10000, shell: false, stdio: 'pipe' };
    const revision = exec(command, ['-c', 'core.fsmonitor=false', 'rev-parse', 'HEAD'], options).trim();
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(revision)) throw Error('invalid revision');
    const trackedDirty = !!exec(command, ['-c', 'core.fsmonitor=false', 'status', '--porcelain=v1', '--untracked-files=no'], options).trim();
    return { revision, trackedDirty };
  } catch (error) {
    if (required) throw Error(`Git provenance required for retained candidate: ${error.message}`);
    return { revision: null, trackedDirty: null };
  }
}
function safeName(name) {
  if (typeof name !== 'string' || !name || name.length > 1024 || /[\x00-\x1f\x7f-\x9f\\:*?"<>|]/.test(name) || path.posix.isAbsolute(name) || name.split('/').some(part => !part || ['.', '..', '__proto__', 'prototype', 'constructor'].includes(part) || /[ .]$/.test(part))) throw Error('Unsafe candidate file path');
  if (/^(?:tests|node_modules|dist|\.git|\.pi|\.cache|\.local-test)(?:\/|$)|\.(?:dll|exe|wav|onnx|gguf|bin)$/i.test(name)) throw Error('Excluded engine/private/test file in candidate');
  return name;
}
function uniqueNames(names) {
  if (!Array.isArray(names) || names.length > MAX_FILES || new Set(names.map(name => safeName(name).toLowerCase())).size !== names.length) throw Error('Duplicate or excessive candidate file paths');
  return names;
}
function sourcePaths(pkg) {
  const explicit = uniqueNames(pkg.files);
  const names = [...new Set([...explicit, 'README.md', 'package.json'])];
  uniqueNames(names); return names.sort();
}
function exactKeys(object, keys) {
  if (!object || typeof object !== 'object' || Array.isArray(object) || ![Object.prototype, null].includes(Object.getPrototypeOf(object))) throw Error('Invalid candidate metadata object');
  assert.deepEqual(Object.keys(object).sort(), [...keys].sort(), 'Unexpected candidate metadata fields');
}
function identityRecord(value, nonempty = false) {
  exactKeys(value, ['bytes', 'sha256']);
  if (!Number.isSafeInteger(value.bytes) || value.bytes < (nonempty ? 1 : 0) || value.bytes > MAX_BYTES || typeof value.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(value.sha256)) throw Error('Invalid candidate size or SHA-256');
}
function validateCandidateManifest(doc) {
  exactKeys(doc, ['schema', 'package', 'artifact', 'source', 'files']);
  if (doc.schema !== 1) throw Error('Unsupported candidate manifest schema');
  exactKeys(doc.package, ['name', 'version']);
  if (typeof doc.package.name !== 'string' || doc.package.name.length > 128 || !/^(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*$/.test(doc.package.name) || typeof doc.package.version !== 'string' || doc.package.version.length > 128 || !/^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(doc.package.version)) throw Error('Invalid candidate package identity');
  exactKeys(doc.artifact, ['filename', 'bytes', 'sha256']);
  safeName(doc.artifact.filename);
  if (doc.artifact.filename.includes('/') || !doc.artifact.filename.endsWith('.tgz')) throw Error('Unsafe candidate archive filename');
  identityRecord({ bytes: doc.artifact.bytes, sha256: doc.artifact.sha256 }, true);
  exactKeys(doc.source, ['revision', 'trackedDirty']);
  if (!(doc.source.revision === null || typeof doc.source.revision === 'string' && doc.source.revision.length <= 128 && !/[\x00-\x1f\x7f-\x9f]/.test(doc.source.revision)) || !(doc.source.trackedDirty === null || typeof doc.source.trackedDirty === 'boolean')) throw Error('Invalid candidate source label');
  if (!doc.files || typeof doc.files !== 'object' || Array.isArray(doc.files) || ![Object.prototype, null].includes(Object.getPrototypeOf(doc.files))) throw Error('Invalid candidate file manifest');
  const names = uniqueNames(Object.keys(doc.files));
  if (!names.includes('package.json') || !names.includes('README.md')) throw Error('Missing mandatory candidate metadata files');
  let total = 0;
  for (const name of names) { identityRecord(doc.files[name]); total += doc.files[name].bytes; }
  if (total > MAX_BYTES) throw Error('Candidate unpacked content exceeds bound');
  return doc;
}
function readCandidateManifest(file) {
  if (!absolute(file)) throw Error('Candidate manifest path must be absolute');
  const fd = fs.openSync(file, 'r');
  try {
    if (!fs.fstatSync(fd).isFile()) throw Error('Candidate manifest must be a file');
    const bytes = Buffer.alloc(MAX_JSON + 1); let length = 0, count;
    while (length < bytes.length && (count = fs.readSync(fd, bytes, length, bytes.length - length, null)) > 0) length += count;
    if (length > MAX_JSON) throw Error('Candidate manifest exceeds JSON bound');
    let doc;
    try { doc = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length))); }
    catch { throw Error('Invalid candidate manifest JSON or UTF-8'); }
    return validateCandidateManifest(doc);
  } finally { fs.closeSync(fd); }
}
function fileIdentity(file, limit = MAX_BYTES, consume) {
  if (!absolute(file)) throw Error('Candidate file path must be absolute');
  const stat = fs.lstatSync(file);
  if (stat.isSymbolicLink() || !stat.isFile()) throw Error('Candidate source must be a regular file, not a symbolic link');
  const fd = fs.openSync(file, 'r');
  try {
    const before = fs.fstatSync(fd); if (!before.isFile() || before.size > limit) throw Error('Candidate file exceeds size bound');
    const hash = crypto.createHash('sha256'), buffer = Buffer.alloc(65536); let bytes = 0, count;
    while ((count = fs.readSync(fd, buffer, 0, Math.min(buffer.length, limit - bytes + 1), null)) > 0) {
      bytes += count; if (bytes > limit) throw Error('Candidate file grew beyond size bound');
      const chunk = buffer.subarray(0, count); hash.update(chunk); consume?.(chunk);
    }
    if (bytes !== before.size || fs.fstatSync(fd).size !== before.size) throw Error('Candidate file changed while hashing');
    return { bytes, sha256: hash.digest('hex') };
  } finally { fs.closeSync(fd); }
}
function createCandidateManifest({ root, descriptor, archive, source = {} }) {
  if (!absolute(root)) throw Error('Candidate source root must be absolute');
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const names = sourcePaths(pkg);
  if (!descriptor || descriptor.name !== pkg.name || descriptor.version !== pkg.version || !Array.isArray(descriptor.files)) throw Error('Unexpected npm pack descriptor');
  const packed = uniqueNames(descriptor.files.map(file => file.path));
  assert.deepEqual([...packed].sort(), names, 'Pack contents differ from approved source allowlist');
  safeName(descriptor.filename);
  if (descriptor.filename.includes('/') || !descriptor.filename.endsWith('.tgz')) throw Error('Unsafe npm archive filename');
  const realRoot = fs.realpathSync(root), files = {};
  for (const name of names) {
    const file = path.join(root, name), relative = path.relative(realRoot, fs.realpathSync(file));
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw Error('Candidate source escapes its root');
    const identity = fileIdentity(file);
    assert.equal(descriptor.files.find(item => item.path === name).size, identity.bytes, 'Source changed since npm pack');
    files[name] = identity;
  }
  return validateCandidateManifest({ schema: 1, package: { name: pkg.name, version: pkg.version }, artifact: { filename: descriptor.filename, ...fileIdentity(archive) }, source: { revision: source.revision ?? null, trackedDirty: source.trackedDirty ?? null }, files });
}
function stageCandidateArchive(archive, manifest, ownedDirectory) {
  validateCandidateManifest(manifest);
  if (!absolute(ownedDirectory)) throw Error('Candidate staging directory must be absolute');
  if (!fs.existsSync(ownedDirectory)) fs.mkdirSync(ownedDirectory);
  const stat = fs.lstatSync(ownedDirectory);
  if (stat.isSymbolicLink() || !stat.isDirectory() || fs.readdirSync(ownedDirectory).length) throw Error('Candidate staging requires an empty real owned directory');
  const staged = path.join(ownedDirectory, 'candidate.tgz'); let fd, owned = false;
  try {
    fd = fs.openSync(staged, 'wx'); owned = true;
    const identity = fileIdentity(archive, manifest.artifact.bytes, chunk => {
      let offset = 0;
      while (offset < chunk.length) { const count = fs.writeSync(fd, chunk, offset, chunk.length - offset); if (count <= 0) throw Error('Incomplete candidate copy'); offset += count; }
    });
    assert.deepEqual(identity, { bytes: manifest.artifact.bytes, sha256: manifest.artifact.sha256 }, 'Candidate archive size or SHA-256 mismatch');
    fs.closeSync(fd); fd = undefined;
    assert.deepEqual(fileIdentity(staged), identity, 'Staged archive bytes differ');
    return staged;
  } catch (error) { if (fd !== undefined) fs.closeSync(fd); if (owned) fs.unlinkSync(staged); throw error; }
}
function verifyInstalledPackage(directory, manifest) {
  validateCandidateManifest(manifest);
  const rootStat = fs.lstatSync(directory); if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw Error('Installed package must be a real directory');
  const names = [];
  function walk(dir, relative = '') {
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      const name = relative ? `${relative}/${item.name}` : item.name;
      safeName(name);
      if (item.isSymbolicLink()) throw Error('Installed candidate contains a symbolic link');
      if (item.isDirectory()) walk(path.join(dir, item.name), name);
      else if (item.isFile()) names.push(name); else throw Error('Non-regular installed candidate entry');
    }
  }
  walk(directory); uniqueNames(names);
  assert.deepEqual(names.sort(), Object.keys(manifest.files).sort(), 'Installed candidate file set differs');
  for (const name of names) assert.deepEqual(fileIdentity(path.join(directory, name), manifest.files[name].bytes), manifest.files[name], `Installed candidate bytes differ: ${name}`);
  return true;
}
module.exports = { parseSmokeArgs, readGitSource, sourcePaths, createCandidateManifest, validateCandidateManifest, readCandidateManifest, stageCandidateArchive, verifyInstalledPackage, fileIdentity };
