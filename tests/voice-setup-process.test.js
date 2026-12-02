const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

async function fixture(t) {
  const api = await import('../spike/voice-setup-process.mjs');
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-setup-process-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.pid = 1234;
  child.kill = () => true;
  const calls = [], stops = [];
  const deps = { spawn: (exe, args, opts) => { calls.push({ exe, args, opts }); return child; }, stop: async c => { stops.push(c); } };
  const command = { executable: process.execPath, args: ['--version'], cwd, timeoutMs: 1000 };
  return { ...api, cwd, child, calls, stops, deps, command };
}

test('setup runner uses argv, isolated caches/environment and actual close status', async t => {
  const f = await fixture(t);
  const result = f.runSetupCommand(f.command, {}, f.deps);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].opts.shell, false);
  assert.equal(f.calls[0].opts.env.OPENAI_API_KEY, undefined);
  assert.equal(f.calls[0].opts.env.NODE_OPTIONS, undefined);
  f.child.emit('exit', 0, null);
  let settled = false; result.finally(() => { settled = true; });
  await new Promise(resolve => setImmediate(resolve)); assert.equal(settled, false);
  f.child.stdout.emit('data', 'version'); f.child.emit('close', 0, null);
  assert.equal((await result).stdout, 'version');
});

test('abort and timeout request stop but retain ownership until process close', async t => {
  for (const timeout of [false, true]) {
    const f = await fixture(t), controller = new AbortController();
    const result = f.runSetupCommand({ ...f.command, timeoutMs: timeout ? 5 : 1000 }, { signal: controller.signal }, f.deps);
    let settled = false;
    result.then(() => { settled = true; }, () => { settled = true; });
    if (timeout) await new Promise(resolve => setTimeout(resolve, 20)); else controller.abort();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.stops.length, 1); assert.equal(settled, false);
    f.child.emit('close', 1, null);
    await assert.rejects(result, timeout ? /timed out/i : /abort|cancel/i);
  }
});

test('direct close cannot settle setup until the pending stop confirmation completes', async t => {
  const f = await fixture(t), controller = new AbortController(); let confirmStop;
  f.deps.stop = () => new Promise(resolve => { confirmStop = resolve; });
  const result = f.runSetupCommand(f.command, { signal: controller.signal }, f.deps);
  let settled = false; result.then(() => { settled = true; }, () => { settled = true; });
  controller.abort(); await new Promise(resolve => setImmediate(resolve));
  f.child.emit('close', 1, null);
  await new Promise(resolve => setImmediate(resolve)); assert.equal(settled, false);
  confirmStop(); await assert.rejects(result, /aborted/); assert.equal(settled, true);
});

test('failed process-tree stop remains unconfirmed even after direct-child close', async t => {
  const f = await fixture(t), controller = new AbortController(), progress = [];
  f.deps.stop = async () => { throw Error('unconfirmed fixture stop'); };
  const result = f.runSetupCommand(f.command, { signal: controller.signal, onProgress: message => progress.push(message) }, f.deps);
  let settled = false; result.then(() => { settled = true; }, () => { settled = true; });
  controller.abort(); await new Promise(resolve => setImmediate(resolve));
  f.child.emit('close', 1, null); await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false, 'Caller ownership must remain held when the tree stop was not confirmed');
  assert.match(progress.join(' '), /unconfirmed|not confirmed|stop request failed/i);
  // This is a fake EventEmitter child with no OS resources. The intentionally
  // unresolved operation is not a product recovery/slot-clear shortcut.
});

test('runner bounds output and rejects nonzero close; no success on error/exit alone', async t => {
  const f = await fixture(t);
  const result = f.runSetupCommand(f.command, {}, f.deps);
  f.child.stderr.emit('data', 'x'.repeat(100000)); f.child.emit('error', Error('installer fault'));
  f.child.emit('close', 7, null);
  await assert.rejects(result, error => error.message.includes('installer fault') && error.stderr.length <= 65536);
});

test('already aborted or invalid shell paths produce no child', async t => {
  const f = await fixture(t), controller = new AbortController(); controller.abort();
  await assert.rejects(f.runSetupCommand(f.command, { signal: controller.signal }, f.deps), /abort|cancel/i);
  for (const patch of [{ executable: 'npm.cmd' }, { executable: path.resolve('npm.cmd') }, { args: ['bad\nargument'] }, { cwd: 'relative' }]) {
    await assert.rejects(f.runSetupCommand({ ...f.command, ...patch }, {}, f.deps), /invalid|absolute|shell/i);
  }
  assert.equal(f.calls.length, 0);
});

test('pip receives the exact os.devnull spelling and npm config paths are distinct', async () => {
  const { setupProcessEnvironment } = await import('../spike/voice-setup-process.mjs');
  const env = setupProcessEnvironment(path.resolve('controlled-setup'), process.execPath, {});
  // pip compares this value to os.devnull as a string before skipping ALL config files.
  assert.equal(env.PIP_CONFIG_FILE, process.platform === 'win32' ? 'nul' : '/dev/null');
  assert.notEqual(env.NPM_CONFIG_USERCONFIG, env.NPM_CONFIG_GLOBALCONFIG);
});

test('real npm reads its isolated registry configuration without conflicting config files', async t => {
  const f = await fixture(t);
  const npmCli = process.env.NPM_CLI_JS || process.env.npm_execpath || path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');
  assert.ok(fs.existsSync(npmCli), 'Set NPM_CLI_JS for this npm setup check');
  fs.writeFileSync(path.join(f.cwd, '.npmrc-setup'), 'registry=https://registry.npmjs.org\n');
  const result = await f.runSetupCommand({ ...f.command, args: [npmCli, 'config', 'get', 'registry'], timeoutMs: 10000 });
  assert.equal(result.stdout.trim(), 'https://registry.npmjs.org');
});

test('a real harmless Node child runs with no inherited provider secrets', async t => {
  const f = await fixture(t);
  const result = await f.runSetupCommand({ ...f.command, args: ['-e', 'if(process.env.NODE_OPTIONS || process.env.OPENAI_API_KEY)process.exit(9);process.stdout.write("fixture-ok")'] });
  assert.equal(result.code, 0); assert.equal(result.stdout, 'fixture-ok');
});
