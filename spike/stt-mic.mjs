import { realpathSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadSttBackend, validateSttResult } from './stt-backend.mjs';
const warm = loadSttBackend;
import { startSttTiming, vadGate } from './stt-core.mjs';
import { runtimeRequire } from './runtime-config.mjs';


const MAX = 160000, TARGET = 156480, CAPTURE_MS = 9780, CAPTURE_TIMEOUT_MS = 30000;
const MANUAL_GRACE_MS = 1000;
const POWERSHELL = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
const DIALOG = "$ErrorActionPreference = 'Stop'; Add-Type -AssemblyName System.Windows.Forms; $r = [System.Windows.Forms.MessageBox]::Show('Press OK, wait a moment, then say a short test phrase. The test lasts about 10 seconds.','Pi VoiceBridge - Microphone test',[System.Windows.Forms.MessageBoxButtons]::OKCancel,[System.Windows.Forms.MessageBoxIcon]::None,[System.Windows.Forms.MessageBoxDefaultButton]::Button2); if ($r -eq [System.Windows.Forms.DialogResult]::OK) { exit 0 } else { exit 2 }";

function confirm(signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return resolve(false);
    const child = spawn(POWERSHELL, ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-Command', DIALOG], { shell: false, windowsHide: false, stdio: 'ignore' });
    let timeout = false;
    const timer = setTimeout(() => { timeout = true; child.kill(); }, 60000);
    const abort = () => child.kill();
    signal.addEventListener('abort', abort, { once: true });
    child.once('error', () => { clearTimeout(timer); signal.removeEventListener('abort', abort); reject(new Error('dialog failed')); });
    child.once('close', code => {
      clearTimeout(timer); signal.removeEventListener('abort', abort);
      if (signal.aborted) return resolve(false);
      if (timeout || (code !== 0 && code !== 2)) return reject(new Error('dialog failed or timed out'));
      resolve(code === 0);
    });
  });
}

export function createManualControl() {
  let reason, wake, maxSeconds = 60;
  const promise = new Promise(resolve => { wake = resolve; });
  return { finish(value = 'manual') { if (!reason) { reason = value; wake(); } }, get finished() { return !!reason; }, get reason() { return reason; }, get maxSeconds() { return maxSeconds; }, configure(value) { maxSeconds = value; }, promise };
}

export function manualSoftMs(maxSeconds, manualMs = Infinity) {
  return Math.max(0, Math.min(manualMs, maxSeconds * 1000));
}

export async function runTrial({ warm, confirm, open, speech, output, emergency, signal = new AbortController().signal, watchdogMs = CAPTURE_TIMEOUT_MS, captureMs = CAPTURE_MS, watchdogRef = false, manual, onRecording = () => {}, onStopping = () => {}, onProcessing = () => {}, manualMs, hardGraceMs = MANUAL_GRACE_MS, onTiming, timingNow }) {
  const prepared = startSttTiming('capture-prepare', onTiming, timingNow);
  const models = await warm();
  try {
    prepared?.();
    if (signal.aborted || !await confirm(signal) || signal.aborted || manual?.finished) return 'cancelled';
    let recorder, recording, failure = false, count = 0, badChunk = false, timedOut = false, captureTimer, hardTimer, capped = false, hardDeadline;
    const maxSeconds = manual?.maxSeconds;
    const softSamples = maxSeconds * 16000, hardSamples = (maxSeconds + 1) * 16000;
    let wake;
    const stopRequested = new Promise(resolve => { wake = resolve; });
    const abort = () => { failure = true; wake(); };
    signal.addEventListener('abort', abort, { once: true });
    // The watchdog remains armed if close is not confirmed; never abandon a pending open.
    let watchdog;
    const armWatchdog = () => {
      clearTimeout(watchdog);
      watchdog = setTimeout(() => { timedOut = true; wake(); emergency(); }, manual ? Math.min(watchdogMs, CAPTURE_TIMEOUT_MS) : watchdogMs);
      if (!watchdogRef) watchdog.unref();
    };
    armWatchdog();
    if (manual) manual.promise.then(wake);
    try {
      recorder = await open({ ...speech, onChunk(chunk) {
        if (!(chunk.samples instanceof Float32Array) || chunk.sampleRate !== 16000 || chunk.channels !== 1) badChunk = true;
        else {
          count += chunk.samples.length;
          if (manual && count >= hardSamples) capped = true;
          else if (manual && count >= softSamples) manual.finish('timeout');
          else if (!manual && count > MAX) badChunk = true;
        }
        if (badChunk || capped || (!manual && count >= TARGET)) wake();
      }, onFailure() { failure = true; wake(); } });
      if (!signal.aborted && !failure && !timedOut && !manual?.finished) {
        if (manual) hardDeadline = performance.now() + manualSoftMs(maxSeconds, manualMs) + Math.max(0, Math.min(hardGraceMs, MANUAL_GRACE_MS));
        recorder.start();
        if (manual) {
          clearTimeout(watchdog);
          const grace = Math.max(0, Math.min(hardGraceMs, MANUAL_GRACE_MS));
          captureTimer = setTimeout(() => manual.finish('timeout'), Math.max(0, hardDeadline - grace - performance.now()));
          hardTimer = setTimeout(() => { capped = true; wake(); }, Math.max(0, hardDeadline - performance.now()));
          onRecording();
        } else captureTimer = setTimeout(wake, captureMs);
        await stopRequested;
        if (manual) { onStopping(); armWatchdog(); }
        recording = await recorder.stop();
        if (manual) {
          // The deadline includes stopping, even if a native call delays timer dispatch.
          if (performance.now() >= hardDeadline) capped = true;
          clearTimeout(captureTimer);
          clearTimeout(hardTimer);
        }
      } else if (!manual?.finished || signal.aborted || failure || timedOut) failure = true;
    } finally {
      clearTimeout(captureTimer);
      clearTimeout(hardTimer);
      signal.removeEventListener('abort', abort);
      if (recorder) { if (manual && !timedOut) armWatchdog(); await recorder.close(); }
      if (!recorder || recorder.isClosed === true) clearTimeout(watchdog);
    }
    if (timedOut) throw new Error('capture timed out');
    if (manual?.finished && !recording && !failure && !signal.aborted && recorder?.isClosed && !recorder.failure) return 'cancelled';
    if (!recorder.isClosed || failure || capped || badChunk || recorder.failure || !recording || recording.complete !== true || recording.droppedFrames !== 0 || recording.endReason?.kind !== 'stopCalled' || recording.sampleRate !== 16000 || recording.channels !== 1 || !(recording.samples instanceof Float32Array) || recording.samples.length === 0 || (manual ? recording.samples.length >= hardSamples : recording.samples.length > MAX) || recording.samples.length !== count || recording.samples.some(x => !Number.isFinite(x))) throw new Error('invalid or incomplete capture');
    if (signal.aborted) throw new Error('trial interrupted');
    await onProcessing(manual?.reason);
    if (signal.aborted) throw new Error('trial interrupted');
    let result;
    if (typeof models.transcribe === 'function') {
      result = validateSttResult(await models.transcribe(recording.samples, { sampleRate: 16000, signal }));
    } else {
      const legacy = await vadGate(recording.samples, models.runVad, pcm => {
        if (signal.aborted) throw new Error('trial interrupted');
        return models.runAsr(pcm);
      });
      result = legacy.speech ? validateSttResult({ kind: 'transcript', text: legacy.asr.text, complete: true }) : { kind: 'no-speech' };
    }
    if (signal.aborted) throw new Error('trial interrupted');
    if (result.kind === 'transcript') {
      output(JSON.stringify(result.text));
      return 'transcribed';
    }
    output('no speech');
    return 'no-speech';
  } finally { await models.dispose(); }
}

// The port follows Node's process IPC interface; injection keeps protocol tests hardware-free.
export async function manualIpcTrial({ port, warm, open, speech, emergency, watchdogMs, manualMs, hardGraceMs, startCue, onTiming, timingNow }) {
  if (!port.connected || typeof port.send !== 'function') throw new Error('IPC required');
  const controller = new AbortController(), manual = createManualControl();
  let state = 'warming', acceptRecord, output, failed = false, recordingSent, warningSent;
  const recordingAlive = () => !failed && !controller.signal.aborted && !manual.finished && state === 'recording';
  const fail = () => { failed = true; controller.abort(); if (acceptRecord) acceptRecord(false); };
  const receive = message => {
    if (!message || typeof message !== 'object' || Array.isArray(message) || typeof message.type !== 'string') return fail();
    if (message.type === 'record' && state === 'ready' && Object.keys(message).length === 2 && Number.isInteger(message.maxSeconds) && message.maxSeconds >= 1 && message.maxSeconds <= 300) { manual.configure(message.maxSeconds); state = 'opening'; acceptRecord(true); return; }
    if (message.type === 'finish' && Object.keys(message).length === 1 && (state === 'ready' || state === 'opening' || state === 'recording' || state === 'finishing' || state === 'processing')) {
      if (state === 'ready') { state = 'finishing'; manual.finish(); acceptRecord(false); }
      else { if (state !== 'processing') state = 'finishing'; manual.finish(); }
      return;
    }
    fail();
  };
  const send = message => new Promise((resolve, reject) => {
    try { port.send(message, error => error ? reject(error) : resolve()); } catch (error) { reject(error); }
  });
  port.on('message', receive);
  port.once('disconnect', fail);
  try {
    const outcome = await runTrial({ warm, open, speech, emergency, watchdogMs, manualMs, hardGraceMs, manual, signal: controller.signal, watchdogRef: true, onTiming, timingNow,
      confirm: () => new Promise(resolve => {
        acceptRecord = resolve;
        if (failed) return resolve(false);
        state = 'ready';
        send({ type: 'ready' }).catch(fail);
      }),
      onRecording: () => {
        state = 'recording';
        recordingSent = send({ type: 'recording' }).then(() => {
          if (startCue && recordingAlive()) {
            Promise.resolve().then(() => { if (recordingAlive()) return startCue(); }).catch(() => {
              if (recordingAlive()) warningSent = send({ type: 'cue-warning' }).catch(fail);
            });
          }
        }).catch(fail);
      },
      onStopping: () => { if (state === 'recording') state = 'finishing'; },
      onProcessing: async reason => { state = 'processing'; if (recordingSent) await recordingSent; if (warningSent) await warningSent; if (failed || controller.signal.aborted) throw new Error('IPC failed'); await send({ type: 'processing', reason }); },
      output: text => { output = text; } });
    if (recordingSent) await recordingSent;
    if (failed || controller.signal.aborted) throw new Error('IPC failed');
    state = 'done';
    if (outcome === 'transcribed') await send({ type: 'result', text: JSON.parse(output) });
    else if (outcome === 'no-speech') await send({ type: 'no-speech' });
    else throw new Error('capture cancelled');
    if (failed) throw new Error('IPC failed');
    return outcome;
  } finally {
    state = 'done';
    port.removeListener('message', receive);
    port.removeListener('disconnect', fail);
  }
}

async function manualIpcMain() {
  let playCue;
  try {
    await manualIpcTrial({ port: process, warm: async () => {
      const models = await warm();
      try { const { prepareStartCue } = await import('./start-cue.mjs'); playCue = await prepareStartCue(); }
      catch (error) { playCue = () => Promise.reject(error); }
      return models;
    }, startCue: () => playCue(),
      open: async options => { const { Recorder, SPEECH } = runtimeRequire()('@handy-computer/recorder'); return Recorder.open({ ...SPEECH, ...options }); },
      speech: { sampleRate: 16000, channels: 'mono', framesPerChunk: 480 }, emergency: () => process.exit(1) });
  } catch { process.exitCode = 1; }
  if (process.connected) process.disconnect();
}

async function ipcTrial() {
  if (!process.connected || typeof process.send !== 'function') throw new Error('IPC required');
  const controller = new AbortController();
  const disconnect = () => { controller.abort(); process.exit(1); };
  process.once('disconnect', disconnect);
  let output;
  try {
    const outcome = await runTrial({ warm, signal: controller.signal, watchdogRef: true,
      confirm: signal => new Promise(resolve => {
        let done = false;
        const finish = value => { if (done) return; done = true; clearTimeout(timer); process.removeListener('message', receive); signal.removeEventListener('abort', abort); resolve(value); };
        const receive = message => finish(message && message.type === 'record' && Object.keys(message).length === 1);
        const abort = () => finish(false);
        const timer = setTimeout(() => finish(false), 65000);
        process.once('message', receive); signal.addEventListener('abort', abort, { once: true });
        process.send({ type: 'ready' }, error => { if (error) finish(false); });
      }),
      open: async options => { const { Recorder, SPEECH } = runtimeRequire()('@handy-computer/recorder'); return Recorder.open({ ...SPEECH, ...options }); },
      speech: { sampleRate: 16000, channels: 'mono', framesPerChunk: 480 }, output: text => { output = text; },
      emergency: () => process.exit(1) });
    if (outcome === 'transcribed') await new Promise((resolve, reject) => process.send({ type: 'result', text: JSON.parse(output) }, error => error ? reject(error) : resolve()));
    else if (outcome === 'no-speech') await new Promise((resolve, reject) => process.send({ type: 'no-speech' }, error => error ? reject(error) : resolve()));
    else process.exitCode = 1;
    process.removeListener('disconnect', disconnect);
    if (process.connected) process.disconnect();
  } catch { process.exitCode = 1; process.removeListener('disconnect', disconnect); if (process.connected) process.disconnect(); }
}

async function main() {
  if (process.argv.length === 3 && process.argv[2] === '--pi-ipc') return ipcTrial();
  if (process.argv.length === 3 && process.argv[2] === '--pi-ipc-manual') return manualIpcMain();
  if (process.argv.length === 3 && process.argv[2] === '--help') { console.log('Usage: node spike/stt-mic.mjs --confirm-window'); return; }
  if (process.argv.length !== 3 || process.argv[2] !== '--confirm-window') throw new Error('expected --confirm-window');
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  process.on('SIGINT', interrupt);
  try {
    console.error('Warming models; no microphone capture yet.');
    const outcome = await runTrial({ warm, confirm: async signal => { console.error('Awaiting confirmation.'); return confirm(signal); },
      open: async options => { console.error('Opening microphone.'); const { Recorder, SPEECH } = runtimeRequire()('@handy-computer/recorder'); return Recorder.open({ ...SPEECH, ...options }); },
      speech: { sampleRate: 16000, channels: 'mono', framesPerChunk: 480 }, output: text => console.log(text),
      emergency: () => { console.error('Capture watchdog timeout; exiting.'); process.exit(1); }, signal: controller.signal, watchdogRef: true });
    if (outcome === 'cancelled') console.error('Trial cancelled before recording.');
  } finally { process.removeListener('SIGINT', interrupt); }
}
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) main().catch(() => { console.error('Trial failed.'); process.exitCode = 1; });
