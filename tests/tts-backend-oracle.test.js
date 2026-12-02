// Bounded mutation checks for this conformance oracle, not a general framework.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
function setup(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'c6 oracle isolated '));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.mkdirSync(path.join(directory, 'spike')); fs.mkdirSync(path.join(directory, 'tests/fixtures'), { recursive: true });
  fs.writeFileSync(path.join(directory, 'package.json'), '{"private":true,"type":"commonjs"}');
  for (const name of ['response-speech.mjs', 'runtime-config.mjs', 'backend-config.mjs']) fs.copyFileSync(path.join(root, 'spike', name), path.join(directory, 'spike', name));
  fs.copyFileSync(path.join(__dirname, 'tts-backend-spawn.test.js'), path.join(directory, 'tests/tts-backend-spawn.test.js'));
  fs.copyFileSync(path.join(__dirname, 'fixtures/tts-contract-adapter.mjs'), path.join(directory, 'tests/fixtures/tts-contract-adapter.mjs'));
  const run = () => {
    const args = ['--test', '--test-reporter=tap', '--test-name-pattern=explicit adapter error frame', path.join(directory, 'tests/tts-backend-spawn.test.js')];
    const env = { ...process.env, NODE_OPTIONS: '' };
    // Nested node:test children must not inherit the outer runner's internal
    // context, which otherwise emits a recursive-run warning and executes zero.
    for (const key of Object.keys(env)) if (key.startsWith('NODE_TEST_')) delete env[key];
    const result = spawnSync(process.execPath, args, { cwd: directory, env, shell: false, encoding: 'utf8', timeout: 10000, maxBuffer: 1024 * 1024 });
    assert.equal(result.error, undefined, result.error?.message); assert.equal(result.signal, null);
    const output = (result.stdout || '') + (result.stderr || '');
    assert.match(output, /# tests 1\b/); assert.match(output, /# skipped 0\b/);
    return { ...result, output, argv: [process.execPath, ...args] };
  };
  const baseline = run(); assert.equal(baseline.status, 0, baseline.output);
  return { directory, run, baseline };
}
test('conformance oracle kills an isolated runtime mutation that ignores the adapter error frame', t => {
  const f = setup(t), file = path.join(f.directory, 'spike/response-speech.mjs');
  const original = fs.readFileSync(file, 'utf8');
  const needle = "if (message.type === 'error') { fail('error'); return; }";
  assert.equal(original.split(needle).length - 1, 1, 'Mutation must target exactly the single-text error frame');
  fs.writeFileSync(file, original.replace(needle, "if (message.type === 'error') continue;"));
  const mutant = f.run(); assert.equal(mutant.status, 1, mutant.output);
  assert.match(mutant.output, /explicit adapter error frame/); assert.match(mutant.output, /completed/);
  t.diagnostic(JSON.stringify({ baselineNativeExit: f.baseline.status, ignoredErrorFrameMutantNativeExit: mutant.status, mutation: 'isolated copied runtime only; product source unchanged' }));
});
test('conformance oracle rejects a broken fixture assertion instead of accepting it as adapter failure', t => {
  const f = setup(t), file = path.join(f.directory, 'tests/fixtures/tts-contract-adapter.mjs');
  const original = fs.readFileSync(file, 'utf8'), literal = 'arg with spaces ;$(not-a-command)';
  assert.equal(original.split(literal).length - 1, 1);
  fs.writeFileSync(file, original.replace(literal, 'BROKEN expected fixture literal'));
  const mutant = f.run(); assert.equal(mutant.status, 1, mutant.output);
  assert.match(mutant.output, /fixture assertion failed/i);
  t.diagnostic(JSON.stringify({ baselineNativeExit: f.baseline.status, brokenFixtureNativeExit: mutant.status, mutation: 'isolated copied fixture only; original unchanged' }));
});
