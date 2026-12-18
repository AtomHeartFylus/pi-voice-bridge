const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const smoke = path.join(root, 'tests/npm-package-smoke.mjs');
const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('NODE_TEST_')));
function run(script, args, env, cwd = root) {
  const argv = [script, ...args];
  const r = spawnSync(process.execPath, argv, { cwd, env, encoding: 'utf8', timeout: 240000, maxBuffer: 16 * 1024 * 1024 });
  console.log('CHILD ' + JSON.stringify({ argv: [process.execPath, ...argv], cwd, status: r.status, signal: r.signal, error: r.error?.message, stdout: r.stdout, stderr: r.stderr }));
  assert.ifError(r.error); assert.equal(r.signal, null); return r;
}
const sha = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const receipt = r => { const m = (r.stdout + r.stderr).match(/SMOKE_RECEIPT (\{[^\n]+\})/); assert.ok(m, 'receipt missing'); return JSON.parse(m[1]); };
test('retained candidate is installed twice without repacking; invalid inputs never install', () => {
  const actual = process.env.NPM_CLI_JS || path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');
  assert.ok(path.isAbsolute(actual) && fs.statSync(actual).isFile(), 'trusted npm required');
  require('./pi-host.cjs').resolveHost();
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'c8 cli candidate '));
  try {
    const trace = path.join(temp, 'trace.jsonl'), forbid = path.join(temp, 'forbid'), wrapper = path.join(temp, 'npm-wrapper.cjs');
    fs.writeFileSync(wrapper, `const fs=require('node:fs'); const {spawnSync}=require('node:child_process'); const args=process.argv.slice(2); fs.appendFileSync(process.env.C8_TRACE,JSON.stringify(args)+'\\n'); if(args[0]==='pack' && fs.existsSync(process.env.C8_FORBID)){console.error('PACK FORBIDDEN');process.exit(91)} const r=spawnSync(process.execPath,[process.env.C8_NPM,...args],{stdio:'inherit',env:process.env}); if(r.error){console.error(r.error);process.exit(92)} if(r.signal){console.error(r.signal);process.exit(93)} process.exit(r.status);`);
    const env = { ...cleanEnv(), NPM_CLI_JS: wrapper, C8_TRACE: trace, C8_FORBID: forbid, C8_NPM: actual };
    const dir = path.join(temp, 'candidate');
    const first = run(smoke, ['--candidate-dir', dir], env); assert.equal(first.status, 0); const a = receipt(first); assert.equal(a.status, 'passed'); assert.equal(a.mode, 'candidate'); assert.deepEqual(a.npmCommands.map(x => [x.command, x.returncode]), [['pack',0],['install',0]]); assert.equal(a.loaderReturncode, 0); assert.match(a.source.revision, /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i); assert.equal(typeof a.source.trackedDirty, 'boolean');
    fs.writeFileSync(forbid, 'forbidden');
    const manifestPath = path.join(dir, 'candidate.json'), manifest = JSON.parse(fs.readFileSync(manifestPath));
    const archive = path.join(dir, manifest.artifact.filename); const before = sha(archive); assert.equal(before, manifest.artifact.sha256);
    const filesBefore = Object.fromEntries(fs.readdirSync(dir).map(f => [f, sha(path.join(dir, f))]));
    const traceBefore = fs.readFileSync(trace, 'utf8');
    const duplicate = run(smoke, ['--candidate-dir', dir], env); assert.notEqual(duplicate.status, 0); assert.match(duplicate.stderr, /EEXIST|already exists/i); assert.equal(fs.readFileSync(trace, 'utf8'), traceBefore); assert.deepEqual(Object.fromEntries(fs.readdirSync(dir).map(f => [f, sha(path.join(dir, f))])), filesBefore);
    const shim = path.join(temp, 'independent harness'); fs.mkdirSync(path.join(shim, 'tests'), { recursive: true });
    for (const f of ['npm-package-smoke.mjs','package-candidate.cjs','pi-host.cjs','voice-config-pi-api.mjs']) fs.copyFileSync(path.join(root, 'tests', f), path.join(shim, 'tests', f));
    fs.writeFileSync(path.join(shim, 'package.json'), JSON.stringify({name:'pi-voice-bridge',version:'0.0.0',files:[]}));
    const shimSmoke = path.join(shim, 'tests/npm-package-smoke.mjs');
    const second = run(shimSmoke, ['--tarball', archive, '--manifest', manifestPath], { ...env, PI_VOICE_TEST_GIT: path.join(temp, 'missing-git.exe') }, shim); assert.equal(second.status, 0); const b = receipt(second); assert.equal(b.status, 'passed'); assert.equal(b.mode, 'tarball'); assert.deepEqual(b.npmCommands.map(x => [x.command,x.returncode]), [['install',0]]); assert.equal(b.loaderReturncode, 0); assert.equal(sha(archive), before); assert.equal(sha(archive), manifest.artifact.sha256);
    assert.equal(Object.hasOwn(b, 'englishSetupReturncode'), false, 'ordinary replay never claims English setup');
    const traceAfter = fs.readFileSync(trace, 'utf8'); const commands = traceAfter.trim().split('\n').map(JSON.parse); assert.deepEqual(commands.map(x => x[0]), ['pack','install','install']); for (const x of commands.filter(x => x[0] === 'install')) for (const flag of ['--offline','--ignore-scripts','--legacy-peer-deps']) assert.ok(x.includes(flag));
    console.log('ARCHIVE_HASH ' + JSON.stringify({before, after:sha(archive), expected:manifest.artifact.sha256})); console.log('NPM_TRACE ' + traceAfter);
    const malformed = path.join(temp, 'malformed.json'); fs.writeFileSync(malformed, '{');
    const invalid = path.join(temp, 'invalid.json'); const bad = structuredClone(manifest); bad.artifact.sha256 = 'invalid'; fs.writeFileSync(invalid, JSON.stringify(bad));
    const tampered = path.join(temp, 'tampered.tgz'); const data = fs.readFileSync(archive); data[0] ^= 1; fs.writeFileSync(tampered, data);
    for (const [tar, man, diagnostic] of [[archive,path.join(temp,'missing.json'),/ENOENT/],[archive,malformed,/Invalid candidate manifest JSON/],[archive,invalid,/Invalid candidate size or SHA-256/],[tampered,manifestPath,/Candidate archive size or SHA-256 mismatch/]]) {
      const r = run(shimSmoke, ['--tarball',tar,'--manifest',man], env, shim); assert.notEqual(r.status, 0); assert.match(r.stderr, diagnostic); assert.deepEqual(receipt(r).npmCommands, []); assert.equal(fs.readFileSync(trace,'utf8'), traceAfter);
    }
    // An English probe failure after a successful loader must not qualify the archive.
    fs.writeFileSync(path.join(shim, 'tests', 'voice-english-pi-api.mjs'), `
      import assert from 'node:assert/strict';
      import path from 'node:path';
      const root = process.env.PI_VOICE_TEST_PACKAGE;
      assert.ok(path.isAbsolute(root));
      assert.equal(path.basename(path.dirname(root)), 'node_modules');
      process.exitCode = 73;
    `);
    const failed = run(shimSmoke, ['--tarball', archive, '--manifest', manifestPath, '--english-setup'], env, shim);
    assert.notEqual(failed.status, 0);
    const failedReceipt = receipt(failed);
    assert.equal(failedReceipt.status, 'failed');
    assert.equal(failedReceipt.loaderReturncode, 0);
    assert.equal(failedReceipt.englishSetupReturncode, 73);
    assert.deepEqual(failedReceipt.npmCommands, [{ command: 'install', returncode: 0 }]);
    assert.equal(sha(archive), before);
    // A passing English probe qualifies the archive and records its zero status; a probe that alters the installed tree after a clean loader must still fail the re-verification that follows it.
    const stub = body => fs.writeFileSync(path.join(shim, 'tests', 'voice-english-pi-api.mjs'), `
      import assert from 'node:assert/strict';
      import fs from 'node:fs';
      import path from 'node:path';
      const root = process.env.PI_VOICE_TEST_PACKAGE;
      assert.ok(path.isAbsolute(root));
      assert.equal(path.basename(path.dirname(root)), 'node_modules');
      ${body}
    `);
    stub('');
    const passed = run(shimSmoke, ['--tarball', archive, '--manifest', manifestPath, '--english-setup'], env, shim);
    assert.equal(passed.status, 0);
    const passedReceipt = receipt(passed);
    assert.equal(passedReceipt.status, 'passed'); assert.equal(passedReceipt.mode, 'tarball');
    assert.equal(passedReceipt.loaderReturncode, 0); assert.equal(passedReceipt.englishSetupReturncode, 0);
    assert.deepEqual(passedReceipt.npmCommands, [{ command: 'install', returncode: 0 }]);
    assert.equal(sha(archive), before);
    stub(`fs.writeFileSync(path.join(root, 'injected-after-loader.txt'), 'x');`);
    const tamperedInstall = run(shimSmoke, ['--tarball', archive, '--manifest', manifestPath, '--english-setup'], env, shim);
    assert.notEqual(tamperedInstall.status, 0);
    assert.match(tamperedInstall.stderr, /Installed candidate file set differs/);
    const tamperedReceipt = receipt(tamperedInstall);
    assert.equal(tamperedReceipt.status, 'failed');
    assert.equal(tamperedReceipt.loaderReturncode, 0); assert.equal(tamperedReceipt.englishSetupReturncode, 0);
    assert.equal(sha(archive), before);
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
});
