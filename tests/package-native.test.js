const { test } = require('node:test');
const assert = require('node:assert/strict');

test('native command completion is pure and settings remains argless', async () => {
  const { install } = await import('../voice-review.ts');
  const commands = {};
  const pi = new Proxy({
    registerCommand: (name, spec) => { commands[name] = spec; },
    registerFlag() {}, registerShortcut() {}, on() {},
  }, { get(target, key) { if (!(key in target)) throw Error(`unexpected pi access: ${String(key)}`); return target[key]; } });
  install(pi, {});
  const complete = commands.voice.getArgumentCompletions;
  assert.equal(typeof complete, 'function');
  const values = ['cancel', 'pause', 'resume', 'status'];
  for (const prefix of ['', 'c', 'pau', 'res', 'status', 'cancel']) {
    assert.deepEqual(complete(prefix), values.filter(v => v.startsWith(prefix)).map(v => ({ value: v, label: v })));
  }
  for (const prefix of ['xyz', 'cancel extra', ' ', 'pause ']) assert.equal(complete(prefix), null);
  assert.equal(commands['voice-settings'].getArgumentCompletions, undefined);
});

test('manifest and root lock declare pi-tui peer', () => {
  assert.equal(require('../package.json').peerDependencies['@earendil-works/pi-tui'], '*');
  assert.equal(require('../package-lock.json').packages[''].peerDependencies['@earendil-works/pi-tui'], '*');
});
