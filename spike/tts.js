const { spawn: realSpawn } = require('node:child_process');
const path = require('node:path');
const POWERSHELL = 'C:/WINDOWS/System32/WindowsPowerShell/v1.0/powershell.exe';
const SCRIPT = path.join(__dirname, 'speech.ps1');
function validate(p) {
  if (!p || typeof p.text !== 'string' || !p.text.trim() || p.text.length > 1200 || typeof p.voice !== 'string' || !p.voice.trim() || p.voice.length > 200 || Buffer.byteLength(JSON.stringify(p), 'utf8') > 8192) throw new Error('Invalid TTS input');
}
function speak(payload, { spawn = realSpawn, signal, timeout = 30000, stopTimeout = 2000 } = {}) {
  validate(payload);
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('Cancelled'));
    let child;
    try { child = spawn(POWERSHELL, ['-NoProfile', '-NonInteractive', '-File', SCRIPT, 'speak'], { shell: false, stdio: ['pipe', 'ignore', 'ignore'] }); }
    catch { return reject(new Error('TTS spawn failed')); }
    let settled = false, reason, stopTimer, closed = false, killing = false;
    const finish = (err) => { if (settled) return; settled = true; clearTimeout(timer); clearTimeout(stopTimer); signal?.removeEventListener('abort', abort); err ? reject(err) : resolve(); };
    const stop = (why) => {
      if (settled || reason) return;
      reason = why;
      clearTimeout(timer);
      stopTimer = setTimeout(() => finish(new Error(`${reason}: stop not confirmed`)), stopTimeout);
      killing = true;
      let killed;
      try { killed = child.kill(); } catch { killed = false; }
      killing = false;
      if (!killed) finish(new Error(`${reason}: kill failed; stop not confirmed`));
      else if (closed) finish(new Error(reason));
    };
    const abort = () => stop('Cancelled');
    const timer = setTimeout(() => stop('TTS timeout'), timeout);
    signal?.addEventListener('abort', abort, { once: true });
    child.on('error', () => stop('TTS process error'));
    child.on('close', code => {
      closed = true;
      if (killing) return;
      finish(reason ? new Error(reason) : code === 0 ? null : new Error('TTS process failed'));
    });
    child.stdin.on('error', () => stop('TTS input error'));
    if (signal?.aborted) abort();
    if (!reason) {
      try { child.stdin.end(Buffer.from(JSON.stringify(payload), 'utf8')); }
      catch { stop('TTS input error'); }
    }
  });
}
module.exports = { speak, validate, POWERSHELL, SCRIPT };
