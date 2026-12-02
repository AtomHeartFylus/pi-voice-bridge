const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
function deadline(promise, label) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(Error(`Deadline: ${label}`)), 5000); })]).finally(() => clearTimeout(timer));
}

test('manual abandoned-lock recovery stops the only disposable writer before explicit unlink and safe retry', async () => {
  const { createVoiceSettingsStore } = await import('../spike/voice-settings.mjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'voice settings recovery '));
  const file = path.join(directory, 'voice-bridge.json'), lock = file + '.lock';
  const store = createVoiceSettingsStore({ file });
  store.update({ autoSend: false, maxSeconds: 60 });
  const original = fs.readFileSync(file), events = [];
  // This controlled fixture has no descendants and never edits the data file.
  // Exiting closes its FD but deliberately leaves an abandoned lock behind.
  const source = `const fs=require('node:fs'); fs.openSync(process.argv[1],'wx'); fs.writeFileSync(process.argv[1],'controlled fixture'); process.send('ready'); process.on('message',message=>{if(message==='stop')process.exit(0)});`;
  const child = spawn(process.execPath, ['-e', source, lock], { shell: false, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], env: { SystemRoot: process.env.SystemRoot || process.env.SYSTEMROOT || 'C:\\Windows' } });
  let closed = false;
  const closure = new Promise(resolve => child.once('close', (code, signal) => { closed = true; events.push('child-close'); resolve({ code, signal }); }));
  const ready = new Promise((resolve, reject) => { child.once('error', reject); child.once('message', message => { if (message === 'ready') { events.push('ready'); resolve(); } else reject(Error('Invalid fixture readiness')); }); child.once('close', () => reject(Error('Fixture closed before readiness'))); });
  try {
    await deadline(ready, 'writer readiness');
    assert.throws(() => store.update({ maxSeconds: 90 }), /EEXIST/); events.push('update-blocked');
    assert.deepEqual(fs.readFileSync(file), original); assert.equal(fs.existsSync(lock), true);
    child.send('stop');
    const result = await deadline(closure, 'controlled writer close');
    assert.deepEqual(result, { code: 0, signal: null });
    assert.deepEqual(fs.readFileSync(file), original); assert.equal(fs.existsSync(lock), true, 'Product must never automatically remove an abandoned lock');
    fs.writeFileSync(file + '.backup', original, { flag: 'wx' });
    // Explicit test-owner action only after the sole participating writer closed.
    fs.unlinkSync(lock); events.push('manual-unlink');
    assert.deepEqual(fs.readFileSync(file + '.backup'), original);
    store.update({ maxSeconds: 90 }); events.push('retry-ok');
    assert.deepEqual(store.read(), { autoSend: false, maxSeconds: 90 });
    assert.deepEqual(events, ['ready', 'update-blocked', 'child-close', 'manual-unlink', 'retry-ok']);
  } finally {
    if (!closed) { child.kill(); await deadline(closure, 'fixture cleanup'); }
    if (closed) fs.rmSync(directory, { recursive: true, force: true });
  }
});
