import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { speechBusy, startSpeechSegments, waitSpeechIdle } from '../../spike/response-speech.mjs';

const [python, scenario] = process.argv.slice(2);
assert.ok(python && path.isAbsolute(python), 'Expected an absolute Python executable');
const completed = new Map([
  ['first-playback-failure', 0], ['second-playback-failure', 1], ['third-playback-failure', 2], ['ordered-success', 3],
]).get(scenario);
assert.notEqual(completed, undefined, 'Unknown playback scenario');
const failure = scenario !== 'ordered-success';
const driver = fileURLToPath(new URL('./speech-composition.py', import.meta.url));
const segments = ['Prima: café.', 'Second: 世界.', 'Third: 🙂.'];
const newline = process.platform === 'win32' ? '\r\n' : '\n';
const frames = [
  '{"type":"synthesizing"}',
  '{"type":"speaking","index":0}', '{"type":"segment-done","index":0}',
  '{"type":"speaking","index":1}', '{"type":"segment-done","index":1}',
  '{"type":"speaking","index":2}', '{"type":"segment-done","index":2}',
].slice(0, 1 + 2 * completed + Number(failure));
frames.push(failure ? '{"type":"error"}' : '{"type":"done"}');
const expectedWire = frames.join(newline) + newline;
const expectedCallbacks = [
  'synthesizing', 'speaking', 'synthesizing', 1, 'speaking', 'synthesizing', 2, 'speaking', 'synthesizing', 3,
].slice(0, 1 + 3 * completed + Number(failure));
const env = {
  SystemRoot: process.env.SystemRoot,
  TEMP: process.env.TEMP,
  TMP: process.env.TMP,
  PI_VOICE_TTS_COMMAND: python,
  PI_VOICE_TTS_ARGS: JSON.stringify(['-I', '-B', '-X', 'utf8', driver, scenario]),
};

async function bounded(promise, stage) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${scenario}: ${stage} timed out`)), 7000);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

let child, nativeClosed, nativeClose, spawnError, ticket, ticketSettled = false, idleSettled = false;
let stdout = '', stderr = '';
const callbacks = [];
try {
  function launch(command, args, spec) {
    assert.equal(child, undefined, 'Only one real child may launch');
    // Only expose stderr for the fixture's playback trace. Do not wrap stdin,
    // stdout, kill or close: the bridge receives the actual ChildProcess.
    child = spawn(command, args, { ...spec, stdio: ['pipe', 'pipe', 'pipe'] });
    nativeClosed = new Promise(resolve => child.once('close', (code, signal) => {
      nativeClose = { code, signal };
      resolve(nativeClose);
    }));
    child.once('error', error => { spawnError = error; });
    child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString('utf8')).slice(0, 2048); });
    return child;
  }
  const deps = {
    env, spawn: launch,
    onState: state => callbacks.push(state),
    onProgress: completed => callbacks.push(completed),
  };
  ticket = startSpeechSegments(segments, deps);
  ticket.closed.then(() => { ticketSettled = true; });
  const idle = waitSpeechIdle().then(() => { idleSettled = true; });
  assert.equal(speechBusy(), true);
  let busyAtExit;
  child.once('exit', () => { busyAtExit = speechBusy(); });

  // Registered after the decoder: this real data event is a handshake after
  // decoding the terminal frame and before any native close can be dispatched.
  // The wire grammar is ASCII, so UTF-8 decoding preserves its exact bytes.
  const terminal = new Promise(resolve => child.stdout.on('data', chunk => {
    stdout = (stdout + chunk).slice(0, 2048);
    if (stdout.includes(frames.at(-1) + newline)) resolve('terminal');
  }));
  const first = await bounded(Promise.race([terminal, nativeClosed]), 'terminal frame or close');
  assert.ifError(spawnError);
  assert.equal(first, 'terminal', 'Expected terminal frame before native close');
  assert.equal(stdout, expectedWire, 'Unexpected Python status wire');
  assert.deepEqual(callbacks, expectedCallbacks, 'Unexpected decoded states/progress');
  assert.equal(nativeClose, undefined, 'Native close has not been dispatched');
  assert.equal(ticketSettled, false, 'A terminal frame must not settle the speech ticket');
  assert.equal(idleSettled, false, 'A terminal frame must not announce idle');
  assert.equal(speechBusy(), true, 'A terminal frame must not release ownership');
  assert.throws(() => startSpeechSegments(['Competitor'], deps), /Speech channel is busy/);

  const [result, close] = await bounded(Promise.all([ticket.closed, nativeClosed, idle]), 'actual close');
  assert.equal(stdout, expectedWire, 'No additional output may arrive before close');
  const attempts = ['playback 1', 'playback 2', 'playback 3'].slice(0, completed + Number(failure));
  assert.equal(stderr, attempts.join(newline) + newline);
  assert.deepEqual(result, failure
    ? { ok: false, reason: 'error', completedSegments: completed }
    : { ok: true, reason: 'completed', completedSegments: 3 });
  if (failure) {
    // The bridge may terminate Python before its natural exit(1) wins the race.
    assert.ok((close.code === 1 && close.signal === null) || (close.code === null && close.signal === 'SIGTERM'), JSON.stringify(close));
  } else {
    assert.deepEqual(close, { code: 0, signal: null });
  }
  assert.equal(busyAtExit, true, 'Native exit is not native close');
  assert.equal(speechBusy(), false, 'Only actual close releases ownership');
  console.log(JSON.stringify({ scenario, stdout, callbacks, busyAtExit, close, result }));
} finally {
  if (child && !nativeClose) {
    child.kill(); // Owned direct fixture; it does not spawn workers.
    await bounded(nativeClosed, 'cleanup close');
  }
}
