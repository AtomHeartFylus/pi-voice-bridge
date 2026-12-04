const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const load = () => import('../scripts/run-tests.mjs');

test('package test scripts invoke the selector modes', () => {
  const { scripts } = JSON.parse(fs.readFileSync(path.join(__dirname, '../package.json'), 'utf8'));
  assert.equal(scripts.test, 'node scripts/run-tests.mjs hermetic');
  assert.equal(scripts['test:host'], 'node scripts/run-tests.mjs host');
});

test('selector classifies fixed filename candidates without dropping unknown extensions', async () => {
  const { selectTests } = await load();
  const host = ['exocom-voice-integration.host.test.js', 'exocom-voice.host.test.js', 'package-candidate-cli.host.test.js', 'voice-activity.host.test.js'];
  const names = [...host, 'valid.test.mjs', 'extra.host.test.cjs', 'ahost.test.js', 'strange.test.py', 'backup.test.js.bak', 'helper.py', 'helper.js', 'dir/name.test.js', 'dir\\name.test.js', 'name.test.', 'name.test.js~'];
  assert.deepEqual(selectTests(names, 'hermetic'), ['ahost.test.js', 'backup.test.js.bak', 'name.test.js~', 'strange.test.py', 'valid.test.mjs']);
  assert.deepEqual(selectTests(names, 'host'), [...host, 'extra.host.test.cjs'].sort());
});

test('hermetic child omits host root without mutating parent; host child retains it', async () => {
  const { run } = await load();
  const key = process.platform === 'win32' ? 'Pi_Voice_Pi_Root' : 'PI_VOICE_PI_ROOT';
  const previous = process.env[key];
  process.env[key] = 'host-root-sentinel';
  try {
    const before = { ...process.env };
    const capture = mode => {
      let childEnv;
      assert.equal(run(mode, { spawn(_command, _args, options) { childEnv = options.env ?? process.env; return { status: 0 }; } }), 0);
      return childEnv;
    };
    const hermetic = capture('hermetic');
    assert.equal(Object.keys(hermetic).some(k => k.toUpperCase() === 'PI_VOICE_PI_ROOT'), false);
    const explicit = spawnSync(process.execPath, ['-e', `
      const { spawnSync } = require('node:child_process');
      const child = spawnSync(process.execPath, ['-e', 'process.stdout.write(process.env.PI_VOICE_PI_ROOT)'],
        { env: { ...process.env, PI_VOICE_PI_ROOT: 'explicit-child-host' }, encoding: 'utf8' });
      if (child.status !== 0 || child.stdout !== 'explicit-child-host') process.exit(1);
    `], { env: hermetic, encoding: 'utf8' });
    assert.ifError(explicit.error); assert.equal(explicit.signal, null); assert.equal(explicit.status, 0);
    assert.deepEqual({ ...process.env }, before);
    // Windows preserves an existing environment key's spelling even when assigned
    // through another case. The plain child-env object is case-sensitive.
    const childHost = Object.entries(capture('host')).find(([name]) => process.platform === 'win32' ? name.toUpperCase() === 'PI_VOICE_PI_ROOT' : name === key);
    assert.equal(childHost?.[1], 'host-root-sentinel');
    assert.deepEqual({ ...process.env }, before);
  } finally {
    if (previous === undefined) delete process.env[key]; else process.env[key] = previous;
  }
});

test('host CLI without a host fails exactly all five selected cases', () => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('NODE_TEST_') && key.toUpperCase() !== 'PI_VOICE_PI_ROOT'));
  env.PI_VOICE_PI_ROOT = '';
  const result = spawnSync(process.execPath, [path.resolve(__dirname, '../scripts/run-tests.mjs'), 'host'], { env, encoding: 'utf8', shell: false });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  assert.equal(result.status, 1);
  const output = result.stdout + result.stderr;
  const failures = [...output.split('ℹ tests 5')[0].matchAll(/^✖ (.+) \([\d.]+ms\)$/gm)].map(m => m[1]);
  assert.deepEqual(failures.sort(), [
    'installed SDK custom followUp stays outside user pending count; user queues remain protective',
    'native in-memory session persists anchors and inert state without timestamp identity',
    'native custom_message anchor is accepted despite regenerated timestamp',
    'retained candidate is installed twice without repacking; invalid inputs never install',
    'native activity fits the installed Pi TUI cell widths and invalidates inside a container',
  ].sort());
  for (const line of ['ℹ tests 5', 'ℹ pass 0', 'ℹ fail 5', 'ℹ skipped 0']) assert.ok(output.includes(line), `missing summary: ${line}`);
});

test('test discovery partitions all matching files into disjoint complete suites', async () => {
  const { selectTests } = await load();
  const names = fs.readdirSync(__dirname);
  const all = names.filter(n => /^[^/\\]+\.test\.[^/\\]+$/.test(n)).sort();
  const hermetic = selectTests(names, 'hermetic'), host = selectTests(names, 'host');
  assert.deepEqual([...hermetic, ...host].sort(), all);
  assert.equal(hermetic.some(n => host.includes(n)), false);
  assert.deepEqual(host, ['exocom-voice-integration.host.test.js', 'exocom-voice.host.test.js', 'package-candidate-cli.host.test.js', 'voice-activity.host.test.js']);
  assert.throws(() => selectTests(names, 'bad'), /Use:/);
  for (const name of host) assert.throws(() => selectTests(names.filter(n => n !== name), 'host'), /Missing expected host/);
});

test('selector returns native child status and fails closed on spawn errors', async t => {
  const { run } = await load();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice selector '));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const n of ['exocom-voice-integration.host.test.js', 'exocom-voice.host.test.js', 'package-candidate-cli.host.test.js', 'voice-activity.host.test.js']) fs.writeFileSync(path.join(dir, n), '');
  assert.equal(run('host', { directory: dir, spawn(command, args, options) { assert.equal(command, process.execPath); assert.equal(options.shell, false); assert.equal(args.length, 5); return { status: 17 }; } }), 17);
  assert.equal(run('host', { directory: dir, spawn: (_command, _args, options) => spawnSync(process.execPath, ['-e', 'process.exit(23)'], options) }), 23);
  assert.equal(run('host', { directory: dir, spawn: () => ({ status: null, error: new Error('fixture spawn failure') }) }), 1);
  assert.equal(run('host', { directory: dir, spawn: () => ({ status: null, signal: 'SIGTERM' }) }), 1);
  assert.throws(() => run('hermetic', { directory: dir }), /Empty hermetic/);
  const cli = spawnSync(process.execPath, [path.resolve(__dirname, '../scripts/run-tests.mjs'), 'invalid'], { encoding: 'utf8', shell: false });
  assert.equal(cli.status, 1); assert.match(cli.stderr, /Use:/);
  const alias = path.join(dir, 'checkout alias');
  fs.symlinkSync(path.resolve(__dirname, '..'), alias, process.platform === 'win32' ? 'junction' : 'dir');
  const aliased = spawnSync(process.execPath, [path.join(alias, 'scripts/run-tests.mjs'), 'invalid'], { encoding: 'utf8', shell: false });
  assert.ifError(aliased.error); assert.equal(aliased.signal, null); assert.equal(aliased.status, 1); assert.match(aliased.stderr, /Use:/);
});
