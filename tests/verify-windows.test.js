const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const load = () => import('../scripts/verify-windows.mjs');
function temp(t) { const root = fs.mkdtempSync(path.join(os.tmpdir(), 'voice gate test ')); t.after(() => fs.rmSync(root, { recursive: true, force: true })); return root; }

test('gate environment isolates profiles and excludes inherited runtime and credential values', async () => {
  const { testEnvironment } = await load();
  const env = testEnvironment({ SystemRoot: 'C:\\Windows', PATH: 'untrusted', NODE_OPTIONS: '--require secret', PI_VOICE_TTS_COMMAND: 'secret', OPENAI_API_KEY: 'sentinel', PYTHONPATH: 'secret', PI_VOICE_PI_INSTALL_ROOT: 'untrusted inherited scope' }, { workspace: path.resolve('isolated'), host: path.resolve('host with spaces'), installationRoot: path.resolve('reviewed installation with spaces'), python: path.resolve('python.exe'), npmCli: path.resolve('npm-cli.js') });
  for (const key of ['NODE_OPTIONS', 'PI_VOICE_TTS_COMMAND', 'OPENAI_API_KEY', 'PYTHONPATH']) assert.equal(env[key], undefined, key);
  assert.equal(env.PI_VOICE_PI_ROOT, path.resolve('host with spaces'));
  assert.equal(env.PI_VOICE_PI_INSTALL_ROOT, path.resolve('reviewed installation with spaces'));
  assert.equal(env.PI_CODING_AGENT_DIR, path.resolve('isolated', 'agent'));
  assert.equal(env.APPDATA, path.resolve('isolated', 'profile', 'AppData', 'Roaming'));
  assert.notEqual(env.PATH, 'untrusted');
});

test('gate forwards Git only by explicit argument and never inherits it or ambient PATH', async () => {
  const { testEnvironment } = await load();
  const options = { workspace: path.resolve('workspace'), host: path.resolve('host'), python: process.execPath, npmCli: process.execPath };
  const inherited = { PATH: 'untrusted', PI_VOICE_TEST_GIT: 'untrusted' };
  const omitted = testEnvironment(inherited, options);
  assert.equal(omitted.PI_VOICE_TEST_GIT, undefined); assert.notEqual(omitted.PATH, inherited.PATH);
  const git = path.resolve('reviewed git', 'git.exe');
  const explicit = testEnvironment(inherited, { ...options, git });
  assert.equal(explicit.PI_VOICE_TEST_GIT, git); assert.equal(explicit.PATH, omitted.PATH);
});

test('runner preserves failed native status and does not execute subsequent checks', async t => {
  const { runChecks } = await load(); const output = temp(t); let calls = 0;
  const results = runChecks([{ name: 'first', command: process.execPath, args: ['-e', 'process.exit(7)'] }, { name: 'never', command: process.execPath, args: [] }], { cwd: output, env: {}, output, spawn(command, args, options) { calls++; assert.equal(options.shell, false); return { status: 7, signal: null, stdout: 'failure detail', stderr: '' }; } });
  assert.equal(calls, 1); assert.equal(results[0].exitCode, 7);
  assert.match(fs.readFileSync(path.join(output, 'first.log'), 'utf8'), /failure detail/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(output, 'checks.json'), 'utf8'))[0].exitCode, 7);
});

test('runner reports spawn failure as unverified and nonzero, never passed', async t => {
  const { runChecks } = await load(); const output = temp(t);
  const [result] = runChecks([{ name: 'missing', command: 'missing', args: [] }], { cwd: output, env: {}, output, spawn: () => ({ status: null, signal: null, error: new Error('ENOENT') }) });
  assert.equal(result.exitCode, null); assert.match(result.error, /ENOENT/);
});

test('host copy compares actual bytes and rejects links rather than following them', async t => {
  const { copyHost } = await load(); const root = temp(t), source = path.join(root, 'source'), destination = path.join(root, 'alternate host'); fs.mkdirSync(source);
  fs.writeFileSync(path.join(source, 'package.json'), '{"name":"fixture"}');
  const receipt = copyHost(source, destination);
  assert.equal(receipt.files, 1); assert.equal(receipt.matched, true);
  assert.equal(fs.readFileSync(path.join(destination, 'package.json'), 'utf8'), '{"name":"fixture"}');
  fs.symlinkSync(destination, path.join(source, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => copyHost(source, path.join(root, 'rejected')), /link|reparse/i);
});

test('host copy rejects a root junction and any pre-existing destination', async t => {
  const { copyHost } = await load(); const root = temp(t), source = path.join(root, 'source');
  fs.mkdirSync(source); fs.writeFileSync(path.join(source, 'file'), 'fixture');
  const alias = path.join(root, 'source alias');
  fs.symlinkSync(source, alias, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => copyHost(alias, path.join(root, 'copy')), /root.*(?:link|reparse|directory)/i);
  const destination = path.join(root, 'destination alias');
  fs.symlinkSync(source, destination, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => copyHost(source, destination), /destination.*(?:link|reparse|exists)/i);
  assert.throws(() => copyHost(source, source), /destination.*exists/i);
  assert.equal(fs.readFileSync(path.join(source, 'file'), 'utf8'), 'fixture');
});

test('installation copy preserves the selected package and hoisted dependency tree', async t => {
  const { copyHostInstallation } = await load(); const root = temp(t);
  const installation = path.join(root, 'reviewed installation');
  const host = path.join(installation, 'node_modules', '@earendil-works', 'pi-coding-agent');
  const dependency = path.join(installation, 'node_modules', '@earendil-works', 'pi-tui');
  fs.mkdirSync(host, { recursive: true }); fs.mkdirSync(dependency, { recursive: true });
  fs.writeFileSync(path.join(installation, 'package.json'), '{"private":true}');
  fs.writeFileSync(path.join(host, 'package.json'), '{"name":"fixture-host"}');
  fs.writeFileSync(path.join(dependency, 'index.js'), 'export const fixture = true;');
  const destination = path.join(root, 'copied installation with spaces');
  const receipt = copyHostInstallation(host, destination, installation);
  assert.equal(receipt.files, 3); assert.equal(receipt.matched, true);
  assert.equal(receipt.packageRelative, path.join('node_modules', '@earendil-works', 'pi-coding-agent'));
  assert.equal(receipt.hostDestination, path.join(destination, receipt.packageRelative));
  assert.equal(fs.readFileSync(path.join(receipt.hostDestination, 'package.json'), 'utf8'), '{"name":"fixture-host"}');
  assert.equal(fs.readFileSync(path.join(destination, 'node_modules', '@earendil-works', 'pi-tui', 'index.js'), 'utf8'), 'export const fixture = true;');
  assert.equal(fs.existsSync(path.join(receipt.hostDestination, 'node_modules')), false, 'Do not pretend hoisted dependencies are package-local');
});

test('installation copy defaults to a self-contained selected package', async t => {
  const { copyHostInstallation, testEnvironment } = await load(); const root = temp(t);
  const host = path.join(root, 'self-contained host'); fs.mkdirSync(host);
  fs.writeFileSync(path.join(host, 'package.json'), '{"name":"fixture-host"}');
  const destination = path.join(root, 'copied host');
  const receipt = copyHostInstallation(host, destination);
  assert.equal(receipt.packageRelative, ''); assert.equal(receipt.hostDestination, destination);
  assert.equal(receipt.files, 1); assert.equal(receipt.matched, true);
  const env = testEnvironment({}, { workspace: root, host: destination, python: process.execPath, npmCli: process.execPath });
  assert.equal(env.PI_VOICE_PI_INSTALL_ROOT, destination);
});

test('installation copy rejects escaped packages and linked or relative scopes before copying', async t => {
  const { copyHostInstallation } = await load(); const root = temp(t);
  const installation = path.join(root, 'installation'), outside = path.join(root, 'outside');
  const host = path.join(installation, 'host'), destination = path.join(root, 'never copied');
  fs.mkdirSync(host, { recursive: true }); fs.mkdirSync(outside);
  assert.throws(() => copyHostInstallation(host, destination, 'relative'), /absolute/);
  assert.throws(() => copyHostInstallation(outside, destination, installation), /outside/);
  const hostAlias = path.join(installation, 'host alias');
  fs.symlinkSync(host, hostAlias, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => copyHostInstallation(hostAlias, destination, installation), /link|reparse/i);
  fs.rmSync(hostAlias);
  const rootAlias = path.join(root, 'installation alias');
  fs.symlinkSync(installation, rootAlias, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => copyHostInstallation(host, destination, rootAlias), /link|reparse/i);
  assert.equal(fs.existsSync(destination), false);
});

test('CLI executes through a directory alias instead of silently succeeding without checks', t => {
  const { spawnSync } = require('node:child_process');
  const root = temp(t), alias = path.join(root, 'checkout alias');
  fs.symlinkSync(path.resolve(__dirname, '..'), alias, process.platform === 'win32' ? 'junction' : 'dir');
  const result = spawnSync(process.execPath, [path.join(alias, 'scripts', 'verify-windows.mjs')], { env: { ...process.env, PI_VOICE_PI_ROOT: '' }, encoding: 'utf8', shell: false });
  assert.equal(result.status, 1, 'The CLI must validate prerequisites, not return a no-op success');
  assert.match(result.stderr, /PI_VOICE_PI_ROOT|gate|matrix/);
});

test('CLI admits only the exact reviewed host candidates before the Python prerequisite', async t => {
  const { spawnSync } = require('node:child_process');
  const root = temp(t);
  for (const [name, version, admitted] of [
    ['@earendil-works/pi-coding-agent', '1.6.0', true],
    ['@earendil-works/pi-coding-agent', '1.6.1', true],
    ['@earendil-works/pi-coding-agent', '1.6.2', false],
    ['@earendil-works/pi-coding-agent', '1.7.0', true],
    ['@earendil-works/pi-coding-agent', '1.7.1', false],
    ['@earendil-works/pi-coding-agent', '1.8.0', false],
    ['@earendil-works/pi-coding-agent', '1.9.1', false],
    ['@earendil-works/pi-coding-agent', '1.10.0', true],
    ['@earendil-works/pi-coding-agent', '1.10.1', false],
    ['wrong-package', '1.6.1', false],
    ['wrong-package', '1.10.0', false],
  ]) {
    await t.test(`${name}@${version}`, () => {
      fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name, version }));
      const env = { ...process.env, PI_VOICE_PI_ROOT: root };
      delete env.PI_VOICE_TEST_PYTHON;
      const result = spawnSync(process.execPath, [path.resolve(__dirname, '../scripts/verify-windows.mjs')], { env, encoding: 'utf8', shell: false });
      assert.equal(result.error, undefined);
      assert.equal(result.status, 1);
      assert.match(result.stderr, admitted ? /PI_VOICE_TEST_PYTHON/ : /reviewed Pi/);
      if (!admitted) assert.match(result.stderr, /1\.6\.0, 1\.6\.1, 1\.7\.0, 1\.10\.0/, 'the refusal names every admitted version');
    });
  }
});

test('admitted host versions are one exported data list', async () => {
  const { ADMITTED_PI_VERSIONS } = await import('../scripts/verify-windows.mjs');
  assert.deepEqual(ADMITTED_PI_VERSIONS, ['1.6.0', '1.6.1', '1.7.0', '1.10.0']);
  assert.ok(Object.isFrozen(ADMITTED_PI_VERSIONS));
});

test('gate requires explicit absolute Git before creating evidence', t => {
  const { spawnSync } = require('node:child_process');
  const root = temp(t), output = path.join(root, 'never-created');
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: '@earendil-works/pi-coding-agent', version: '1.7.0' }));
  for (const git of ['', 'relative-git.exe']) {
    const env = { ...process.env, PI_VOICE_PI_ROOT: root, PI_VOICE_TEST_PYTHON: process.execPath, NPM_CLI_JS: process.execPath, PI_VOICE_TEST_GIT: git, PI_VOICE_TEST_OUTPUT: output };
    const result = spawnSync(process.execPath, [path.resolve(__dirname, '../scripts/verify-windows.mjs')], { env, encoding: 'utf8', shell: false });
    assert.equal(result.error, undefined); assert.equal(result.status, 1); assert.match(result.stderr, /PI_VOICE_TEST_GIT/); assert.equal(fs.existsSync(output), false);
  }
});

test('regression matrix runs both suites and fails fast on host failure', async t => {
  const { regressionChecks, runChecks } = await load(); const output = temp(t);
  const checks = regressionChecks({ npmCli: 'npm-cli', python: 'python', project: output });
  assert.deepEqual(checks.map(c => c.name), ['npm-test', 'npm-test-host', 'python-tests', 'steering-api', 'config-api', 'workflow-api', 'npm-smoke']);
  assert.deepEqual(checks[0].args, ['npm-cli', 'test']);
  assert.deepEqual(checks[1].args, ['npm-cli', 'run', 'test:host']);
  let calls = 0;
  const results = runChecks(checks, { cwd: output, env: {}, output, spawn(_command, _args, options) { assert.equal(options.shell, false); calls++; return { status: calls === 2 ? 19 : 0, signal: null }; } });
  assert.equal(calls, 2); assert.deepEqual(results.map(r => r.exitCode), [0, 19]);
});

test('workflow probe runs against the isolated project and its failure prevents package smoke', async t => {
  const { regressionChecks, runChecks } = await load();
  const output = temp(t), project = path.join(output, 'isolated project');
  const checks = regressionChecks({ npmCli: 'npm-cli', python: 'python', project });
  const probe = path.resolve(__dirname, '../tests/voice-workflow-pi-api.mjs');
  const results = runChecks(checks, { cwd: output, env: {}, output, spawn(command, args, options) {
    if (!args.includes(probe)) return { status: 0 };
    assert.equal(command, process.execPath);
    assert.deepEqual(args, [probe]);
    assert.equal(options.cwd, project);
    assert.equal(options.shell, false);
    return { status: 23, stderr: 'workflow probe failed' };
  } });
  assert.equal(results.at(-1).name, 'workflow-api');
  assert.equal(results.at(-1).exitCode, 23);
  assert.equal(fs.readFileSync(path.join(output, 'workflow-api.log'), 'utf8'), 'workflow probe failed');
  assert.equal(fs.existsSync(path.join(output, 'npm-smoke.log')), false);
});

test('native process exit code is retained without a formatter or shell', async t => {
  const { runChecks } = await load(); const output = temp(t);
  const [result] = runChecks([{ name: 'native-exit', command: process.execPath, args: ['-e', 'process.stderr.write("fixture failure"); process.exit(9)'] }], { cwd: output, env: {}, output });
  assert.equal(result.exitCode, 9); assert.match(fs.readFileSync(path.join(output, 'native-exit.log'), 'utf8'), /fixture failure/);
});
