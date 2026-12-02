const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const path = require('node:path');

async function fixture(t) {
  const api = await import('../spike/response-speech.mjs');
  let launched;
  const child = new EventEmitter();
  child.stdout = new EventEmitter(); child.stdout.setEncoding = () => {};
  child.stdin = new EventEmitter(); child.stdin.end = bytes => { child.request = JSON.parse(bytes.toString()); };
  child.kill = () => { child.killed = true; return true; };
  const spawn = (command, args, options) => { launched = { command, args, options }; return child; };
  const env = { SystemRoot: 'C:\\Windows', OPENAI_API_KEY: 'never-forward', NODE_OPTIONS: '--inspect',
    PI_VOICE_TTS_COMMAND: process.execPath,
    PI_VOICE_TTS_ARGS: JSON.stringify([path.resolve('adapter.mjs'), '--provider', 'alternative']),
    PI_VOICE_TTS_OPTIONS: JSON.stringify({ voice: 'alternative-voice', language: 'ja', speed: 1.2 }) };
  t.after(() => child.emit('close', null, 'SIGTERM'));
  return { api, child, env, launch: () => launched, deps: { spawn, env }, emit: line => child.stdout.emit('data', line + '\n') };
}

test('custom TTS command receives structured args and multilingual options through stdin only', async t => {
  const f = await fixture(t);
  const ticket = f.api.startSpeech('こんにちは', f.deps);
  assert.equal(f.launch().command, process.execPath);
  assert.deepEqual(f.launch().args, JSON.parse(f.env.PI_VOICE_TTS_ARGS));
  assert.equal(f.launch().options.shell, false);
  assert.equal(f.launch().options.env.OPENAI_API_KEY, undefined);
  assert.equal(f.launch().options.env.NODE_OPTIONS, undefined);
  assert.deepEqual(f.child.request, { text: 'こんにちは', options: { voice: 'alternative-voice', language: 'ja', speed: 1.2 } });
  for (const type of ['synthesizing', 'speaking', 'done']) f.emit(JSON.stringify({type}));
  f.child.emit('close', 0, null);
  assert.deepEqual(await ticket.closed, {ok:true, reason:'completed'});
});

test('custom segmented TTS preserves progress and retains ownership until actual close', async t => {
  const f = await fixture(t), progress = [];
  const ticket = f.api.startSpeechSegments(['Hello', '世界'], {...f.deps, onProgress: n => progress.push(n)});
  assert.deepEqual(f.child.request.segments, ['Hello', '世界']);
  assert.equal(f.child.request.options.language, 'ja');
  f.emit('{"type":"synthesizing"}'); f.emit('{"type":"speaking","index":0}'); f.emit('{"type":"segment-done","index":0}');
  assert.deepEqual(progress, [1]);
  const stopped = ticket.stop();
  assert.equal(f.child.killed, true); assert.equal(f.api.speechBusy(), true);
  f.child.emit('close', null, 'SIGTERM');
  assert.equal(await stopped, true);
  assert.deepEqual(await ticket.closed, {ok:false, reason:'cancelled', completedSegments:1});
  assert.equal(f.api.speechBusy(), false);
});
