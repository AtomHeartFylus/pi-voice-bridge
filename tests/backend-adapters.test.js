import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadSttBackend, validateSttResult } from '../spike/stt-backend.mjs';
import { runTrial } from '../spike/stt-mic.mjs';

test('STT boundary accepts complete multilingual transcripts and no speech only', () => {
  assert.deepEqual(validateSttResult({ kind: 'transcript', text: 'Bonjour le monde', complete: true }), { kind: 'transcript', text: 'Bonjour le monde', complete: true });
  assert.deepEqual(validateSttResult({ kind: 'no-speech' }), { kind: 'no-speech' });
  for (const value of [null, {}, { kind: 'no-speech', text: '' }, { kind: 'transcript', text: 'hello', complete: false }, { kind: 'transcript', text: 'hello\u0000', complete: true }, { kind: 'transcript', text: '', complete: true }, { kind: 'transcript', text: 'hello', complete: true, aborted: true }]) assert.throws(() => validateSttResult(value));
});

test('custom factories receive only options, never reference timing hooks', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'stt-timing-adapter-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const adapter = path.join(dir, 'custom.mjs');
  await writeFile(adapter, `export async function createSttBackend(input) {
    if (Object.keys(input).join() !== 'options' || Object.keys(input.options).length) throw Error('unexpected factory inputs');
    return { async transcribe() {}, async dispose() {} };
  }`);
  let calls = 0;
  const backend = await loadSttBackend({ adapter, optionsJson: '{}', onTiming: () => { calls++; }, timingNow: () => ++calls });
  await backend.dispose();
  assert.equal(calls, 0);
});

test('configured backend is used by capture and disposed', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'stt-adapter-'));
  try {
    const adapter = path.join(dir, 'adapter.mjs');
    await writeFile(adapter, `export async function createSttBackend({options}) { return { async transcribe(pcm, request) { if (!(pcm instanceof Float32Array) || request.sampleRate !== 16000 || !request.signal) throw Error('request'); return options.result === 'oversized' ? {kind:'transcript',text:'x'.repeat(4097),complete:true} : options.result ?? {kind:'transcript', text: options.language, complete:true}; }, async dispose() { globalThis.sttDisposed++; } }; }`);
    const pcm = new Float32Array(156480); let chunk; const output = [];
    const recorder = { isClosed:false, start() { queueMicrotask(() => chunk({samples:pcm,sampleRate:16000,channels:1})); }, async stop() { return {samples:pcm,sampleRate:16000,channels:1,complete:true,droppedFrames:0,endReason:{kind:'stopCalled'}}; }, async close() { this.isClosed=true; } };
    const trial = options => runTrial({warm:() => loadSttBackend({adapter,optionsJson:JSON.stringify(options)}), confirm:async () => true, open:async o => {chunk=o.onChunk; recorder.isClosed=false; return recorder;}, speech:{}, output:x => output.push(x), emergency:() => {}});
    globalThis.sttDisposed = 0;
    assert.equal(await trial({language:'Bonjour'}), 'transcribed'); assert.equal(output.pop(), '"Bonjour"');
    assert.equal(await trial({result:{kind:'no-speech'}}), 'no-speech');
    await assert.rejects(trial({result:'oversized'}));
    for (const text of ['\ud800', 'bad\ntext']) await assert.rejects(trial({result:{kind:'transcript',text,complete:true}}));
    assert.equal(globalThis.sttDisposed, 5);
    assert.equal(validateSttResult({kind:'transcript',text:'x'.repeat(4096),complete:true}).text.length, 4096);
    const previousAdapter = process.env.PI_VOICE_STT_ADAPTER, previousOptions = process.env.PI_VOICE_STT_OPTIONS;
    try {
      process.env.PI_VOICE_STT_ADAPTER = adapter; process.env.PI_VOICE_STT_OPTIONS = JSON.stringify({language:'Deutsch'});
      const configured = await loadSttBackend();
      assert.equal((await configured.transcribe(pcm, {sampleRate:16000, signal:new AbortController().signal})).text, 'Deutsch');
      await configured.dispose();
    } finally {
      if (previousAdapter === undefined) delete process.env.PI_VOICE_STT_ADAPTER; else process.env.PI_VOICE_STT_ADAPTER = previousAdapter;
      if (previousOptions === undefined) delete process.env.PI_VOICE_STT_OPTIONS; else process.env.PI_VOICE_STT_OPTIONS = previousOptions;
    }
    await assert.rejects(loadSttBackend({adapter:'relative.mjs'}));
    await assert.rejects(loadSttBackend({adapter,optionsJson:'[]'}));
    const bad = path.join(dir,'bad.mjs'); await writeFile(bad, `export async function createSttBackend() { return {dispose() { globalThis.sttDisposed++; }} }`);
    await assert.rejects(loadSttBackend({adapter:bad})); assert.equal(globalThis.sttDisposed, 7);
    const missing = path.join(dir, 'missing.mjs'); await writeFile(missing, 'export const wrong = 1;');
    await assert.rejects(loadSttBackend({adapter:missing}));
  } finally { delete globalThis.sttDisposed; await rm(dir,{recursive:true,force:true}); }
});

test('STT UTF-16 boundaries preserve multilingual content without normalization', () => {
  const valid = ['こんにちは', ' Bonjour ', '😀'.repeat(2048), 'e\u0301'.repeat(2048), 'x'.repeat(4096)];
  for (const text of valid) assert.equal(validateSttResult({ kind: 'transcript', text, complete: true }).text, text);
  for (const text of ['', '   ', 'x'.repeat(4097), '😀'.repeat(2048) + 'x', '\ud800', '\udc00', 'line\nbreak', 'bad\u009f']) assert.throws(() => validateSttResult({ kind: 'transcript', text, complete: true }));
  for (const extra of [{ confidence: 1 }, { partial: true }]) assert.throws(() => validateSttResult({ kind: 'transcript', text: 'valid', complete: true, ...extra }));
  assert.throws(() => validateSttResult(Object.assign(Object.create(null), { kind: 'no-speech' })));
});

test('custom STT factory/transcribe failure, cooperative abort and late result dispose without fallback or output', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'c6-stt-contract-'));
  const adapter = path.join(directory, 'adapter.mjs');
  await writeFile(adapter, `export async function createSttBackend({options}) {
    if(options.mode==='factory')throw Error('C6_FACTORY_FAILURE');
    return { async transcribe(pcm,{signal}) {
      globalThis.__c6SttEntered();
      if(options.mode==='failure')throw Error('C6_TRANSCRIBE_FAILURE');
      if(options.mode==='abort')await new Promise((resolve,reject)=>{const abort=()=>reject(Error('C6_ABORT'));if(signal.aborted)abort();else signal.addEventListener('abort',abort,{once:true})});
      if(options.mode==='late')await globalThis.__c6SttGate;
      return {kind:'transcript',text:'late result',complete:true};
    },async dispose(){globalThis.__c6SttDisposed++} };
  }`);
  const withDeadline = async promise => { let timer; try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(Error('C6 fixture deadline')), 5000); })]); } finally { clearTimeout(timer); } };
  try {
    for (const mode of ['factory', 'failure', 'abort', 'late']) {
      const controller = new AbortController(), output = []; let enter, release, opened = 0, chunk;
      const entered = new Promise(resolve => { enter = resolve; });
      globalThis.__c6SttEntered = enter; globalThis.__c6SttDisposed = 0; globalThis.__c6SttGate = new Promise(resolve => { release = resolve; });
      const samples = new Float32Array(156480);
      const recorder = { isClosed: false, start() { queueMicrotask(() => chunk({ samples, sampleRate: 16000, channels: 1 })); }, async stop() { return { samples, sampleRate: 16000, channels: 1, complete: true, droppedFrames: 0, endReason: { kind: 'stopCalled' } }; }, async close() { this.isClosed = true; } };
      const operation = runTrial({ warm: () => loadSttBackend({ adapter, optionsJson: JSON.stringify({ mode }) }), confirm: async () => true, open: async options => { opened++; chunk = options.onChunk; return recorder; }, speech: {}, signal: controller.signal, output: value => output.push(value), emergency: () => assert.fail('Unexpected watchdog') });
      // Attach a rejection handler immediately; failure can precede our handshake.
      const settled = operation.then(value => ({ value }), error => ({ error }));
      try {
        if (mode === 'abort' || mode === 'late') { await withDeadline(entered); controller.abort(); release(); }
        const result = await withDeadline(settled); assert.ok(result.error, mode);
        assert.match(result.error.message, mode === 'factory' ? /C6_FACTORY_FAILURE/ : mode === 'failure' ? /C6_TRANSCRIBE_FAILURE/ : mode === 'abort' ? /C6_ABORT/ : /trial interrupted/);
        assert.deepEqual(output, []); assert.equal(globalThis.__c6SttDisposed, mode === 'factory' ? 0 : 1);
        assert.equal(opened, mode === 'factory' ? 0 : 1); if (opened) assert.equal(recorder.isClosed, true);
      } finally { controller.abort(); release(); await withDeadline(settled); }
    }
  } finally { delete globalThis.__c6SttEntered; delete globalThis.__c6SttDisposed; delete globalThis.__c6SttGate; await rm(directory, { recursive: true, force: true }); }
});

test('configured .js ES modules load and direct worker options use the same bounded validation', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'stt-js-module-'));
  try {
    const adapter = path.join(dir, 'adapter.js');
    await writeFile(path.join(dir, 'package.json'), JSON.stringify({type:'module'}));
    await writeFile(adapter, `export async function createSttBackend({options}) { return {async transcribe() {return {kind:'transcript',text:options.language,complete:true};},async dispose(){}}; }`);
    const { resolveVoiceSettings, buildVoiceRuntimeEnv } = await import('../spike/voice-settings.mjs');
    const settings = resolveVoiceSettings({stored:{sttAdapter:adapter,sttOptions:{language:'日本語'}},env:{}});
    const env = buildVoiceRuntimeEnv(settings, {});
    const backend = await loadSttBackend({adapter:env.PI_VOICE_STT_ADAPTER,optionsJson:env.PI_VOICE_STT_OPTIONS});
    try { assert.equal((await backend.transcribe(new Float32Array(1),{})).text,'日本語'); }
    finally { await backend.dispose(); }
    for (const optionsJson of [JSON.stringify({value:'x'.repeat(4097)}),'{"__proto__":{}}','{"value":1e999}']) {
      await assert.rejects(loadSttBackend({adapter,optionsJson}));
    }
  } finally { await rm(dir,{recursive:true,force:true}); }
});
