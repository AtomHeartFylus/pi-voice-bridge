const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { resolveHost, loadHostModule, resolveHostDependency } = require('./pi-host.cjs');
const { spawnSync } = require('node:child_process');

test('host root and manifest validation', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi host '));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const manifest = path.join(root, 'package.json');
  const write = value => fs.writeFileSync(manifest, value);
  assert.throws(() => resolveHost(''), /PI_VOICE_PI_ROOT/);
  assert.throws(() => resolveHost('relative'), /absolute/i);
  assert.throws(() => resolveHost(path.join(root, 'missing')), /PI_VOICE_PI_ROOT|manifest/i);
  write('{'); assert.throws(() => resolveHost(root), /manifest|package/i);
  write(JSON.stringify({ name: 'other', version: '1.0.0' }));
  assert.throws(() => resolveHost(root), /package|name/i);
  write(JSON.stringify({ name: '@earendil-works/pi-coding-agent', version: 'invalid' }));
  assert.throws(() => resolveHost(root), /version/i);
  write(JSON.stringify({ name: '@earendil-works/pi-coding-agent', version: '1.0.0' }));
  assert.equal(resolveHost(root), root);
  assert.throws(() => resolveHost(root, { nodeVersion: '22.0.0' }), /Node.*24/);
});

test('host dependency resolves nested and explicitly scoped hoisted layouts', t => {
  const scope = fs.mkdtempSync(path.join(os.tmpdir(), 'pi dependency layouts '));
  t.after(() => fs.rmSync(scope, { recursive: true, force: true }));
  const host = path.join(scope, 'node_modules/@earendil-works/pi-coding-agent');
  fs.mkdirSync(host, { recursive: true });
  fs.writeFileSync(path.join(host, 'package.json'), JSON.stringify({ name: '@earendil-works/pi-coding-agent', version: '1.7.0' }));
  const makeTui = base => {
    const dir = path.join(base, 'node_modules/@earendil-works/pi-tui');
    fs.mkdirSync(path.join(dir, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: '@earendil-works/pi-tui', main: 'dist/index.js' }));
    const entry = path.join(dir, 'dist/index.js'); fs.writeFileSync(entry, '');
    return fs.realpathSync(entry);
  };
  const hoisted = makeTui(scope);
  assert.equal(resolveHostDependency('@earendil-works/pi-tui', host, scope), hoisted);
  const saved = process.env.PI_VOICE_PI_INSTALL_ROOT;
  try {
    delete process.env.PI_VOICE_PI_INSTALL_ROOT;
    assert.throws(() => resolveHostDependency('@earendil-works/pi-tui', host), /outside.*PI_VOICE_PI_INSTALL_ROOT/);
    const nestedHost = path.join(scope, 'nested-host'); fs.mkdirSync(nestedHost);
    fs.writeFileSync(path.join(nestedHost, 'package.json'), JSON.stringify({ name: '@earendil-works/pi-coding-agent', version: '1.7.0' }));
    const nested = makeTui(nestedHost);
    assert.equal(resolveHostDependency('@earendil-works/pi-tui', nestedHost), nested);
  } finally {
    if (saved === undefined) delete process.env.PI_VOICE_PI_INSTALL_ROOT; else process.env.PI_VOICE_PI_INSTALL_ROOT = saved;
  }
});

test('host dependency rejects unknown, missing, outside and malformed scopes', t => {
  const scope = fs.mkdtempSync(path.join(os.tmpdir(), 'pi dependency negatives '));
  t.after(() => fs.rmSync(scope, { recursive: true, force: true }));
  const host = path.join(scope, 'host'); fs.mkdirSync(host);
  fs.writeFileSync(path.join(host, 'package.json'), JSON.stringify({ name: '@earendil-works/pi-coding-agent', version: '1.7.0' }));
  const dep = '@earendil-works/pi-tui';
  assert.throws(() => resolveHostDependency('other', host, scope), /Unknown.*dependency/);
  assert.throws(() => resolveHostDependency(dep, host, scope), /Cannot resolve host dependency/);
  assert.throws(() => resolveHostDependency(dep, host, 'relative'), /absolute/);
  assert.throws(() => resolveHostDependency(dep, host, path.join(scope, 'missing')), /PI_VOICE_PI_INSTALL_ROOT/);
  assert.throws(() => resolveHostDependency(dep, host, path.join(host, 'package.json')), /PI_VOICE_PI_INSTALL_ROOT/);
  const other = path.join(scope, 'other'); fs.mkdirSync(other);
  assert.throws(() => resolveHostDependency(dep, host, other), /Selected Pi host is outside/);
});

test('host modules fail early for missing files, exports and required methods', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi alternate host '));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: '@earendil-works/pi-coding-agent', version: '1.6.0', type: 'module' }));
  await assert.rejects(async () => loadHostModule('agent', root), /Pi host API.*agent-session/i);
  const directory = path.join(root, 'dist', 'core'); fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'agent-session.js'), 'export class Wrong {}');
  await assert.rejects(async () => loadHostModule('agent', root), /Pi host API.*AgentSession/);
  const incomplete = fs.mkdtempSync(path.join(os.tmpdir(), 'pi incomplete host '));
  t.after(() => fs.rmSync(incomplete, { recursive: true, force: true }));
  fs.cpSync(root, incomplete, { recursive: true });
  fs.writeFileSync(path.join(incomplete, 'dist/core/agent-session.js'), 'export class AgentSession {}');
  await assert.rejects(async () => loadHostModule('agent', incomplete), /Pi host API.*sendUserMessage/);
});

test('valid alternate host exports and getters are checked without invoking getters', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi valid host with spaces '));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: '@earendil-works/pi-coding-agent', version: '1.6.0', type: 'module' }));
  fs.mkdirSync(path.join(root, 'dist/core'), { recursive: true });
  fs.writeFileSync(path.join(root, 'dist/core/agent-session.js'), 'export class AgentSession { sendUserMessage() {} sendCustomMessage() {} _queueSteer() {} _queueFollowUp() {} get pendingMessageCount() { throw Error("must not invoke"); } }');
  assert.equal(typeof (await loadHostModule('agent', root)).AgentSession, 'function');
});

test('actual API probes reject bad roots nonzero with actionable root errors', () => {
  for (const name of ['voice-steering-pi-api.mjs', 'voice-config-pi-api.mjs', 'voice-workflow-pi-api.mjs', 'npm-package-smoke.mjs']) {
    const result = spawnSync(process.execPath, [path.join(__dirname, name)], { env: { ...process.env, PI_VOICE_PI_ROOT: 'relative' }, encoding: 'utf8', shell: false });
    assert.notEqual(result.status, 0, name);
    assert.match(result.stderr, /PI_VOICE_PI_ROOT.*absolute|absolute.*PI_VOICE_PI_ROOT/, name);
  }
});
