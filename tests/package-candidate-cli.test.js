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
test('retained CLI fails before directory creation or npm when Git is unavailable', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'provenance cli '));
  try {
    const host = path.join(temp, 'host'); fs.mkdirSync(host);
    fs.writeFileSync(path.join(host, 'package.json'), JSON.stringify({ name: '@earendil-works/pi-coding-agent', version: '1.7.0' }));
    const trace = path.join(temp, 'npm-called'), npm = path.join(temp, 'npm.cjs');
    fs.writeFileSync(npm, `require('node:fs').writeFileSync(${JSON.stringify(trace)}, 'called'); process.exit(91);`);
    const dir = path.join(temp, 'candidate');
    const env = { ...cleanEnv(), PI_VOICE_PI_ROOT: host, NPM_CLI_JS: npm, PI_VOICE_TEST_GIT: path.join(temp, 'missing-git.exe') };
    const r = run(smoke, ['--candidate-dir', dir], env);
    assert.notEqual(r.status, 0); assert.match(r.stderr, /Git provenance/);
    assert.equal(fs.existsSync(dir), false); assert.equal(fs.existsSync(trace), false);
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
});

test('temporary mode proceeds without Git; tarball mode does not require Git', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'provenance modes '));
  try {
    const host = path.join(temp, 'host'); fs.mkdirSync(host);
    fs.writeFileSync(path.join(host, 'package.json'), JSON.stringify({ name: '@earendil-works/pi-coding-agent', version: '1.7.0' }));
    const trace = path.join(temp, 'npm-called'), npm = path.join(temp, 'npm.cjs');
    fs.writeFileSync(npm, `require('node:fs').writeFileSync(${JSON.stringify(trace)}, process.argv[2]); process.exit(91);`);
    const env = { ...cleanEnv(), PI_VOICE_PI_ROOT: host, NPM_CLI_JS: npm, PI_VOICE_TEST_GIT: path.join(temp, 'missing-git.exe') };
    const ordinary = run(smoke, [], env); assert.notEqual(ordinary.status, 0);
    assert.equal(fs.readFileSync(trace, 'utf8'), 'pack'); assert.doesNotMatch(ordinary.stderr, /Git provenance/);
    fs.unlinkSync(trace);
    const replay = run(smoke, ['--tarball', path.join(temp, 'missing.tgz'), '--manifest', path.join(temp, 'missing.json')], env);
    assert.notEqual(replay.status, 0); assert.match(replay.stderr, /ENOENT/); assert.doesNotMatch(replay.stderr, /Git provenance/); assert.equal(fs.existsSync(trace), false);
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
});

test('CLI argument errors precede host and npm', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'c8 cli flags '));
  try {
    const env = { ...cleanEnv(), PI_VOICE_PI_ROOT: path.join(temp, 'missing-host'), NPM_CLI_JS: path.join(temp, 'missing-npm') };
    const abs = path.join(temp, 'candidate');
    for (const args of [['--unknown', abs], ['--candidate-dir', abs, '--candidate-dir', abs], ['--candidate-dir'], ['--candidate-dir', 'relative'], ['--tarball', abs], ['--candidate-dir', abs, '--manifest', abs]]) {
      const r = run(smoke, args, env); assert.notEqual(r.status, 0); assert.match(r.stderr, /Use: node tests\/npm-package-smoke\.mjs/); assert.doesNotMatch(r.stderr, /PI_VOICE_PI_ROOT|SMOKE_RECEIPT/);
    }
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
});
