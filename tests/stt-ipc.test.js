const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const load = () => import('../spike/stt-mic.mjs');
const tick = () => new Promise(resolve => setImmediate(resolve));
function fixture(sampleCount = 480) {
  const port = new EventEmitter(); port.connected = true;
  const sent = [], events = []; let options, releaseOpen;
  port.send = (message, cb) => { sent.push(message); cb(); };
  const pcm = new Float32Array(sampleCount);
  const recorder = {
    isClosed: false,
    start() { events.push('start'); options.onChunk({ samples: pcm, sampleRate: 16000, channels: 1 }); },
    async stop() { events.push('stop'); return { samples: pcm, sampleRate: 16000, channels: 1, complete: true, droppedFrames: 0, endReason: { kind: 'stopCalled' } }; },
    async close() { events.push('close'); this.isClosed = true; },
  };
  const deps = { port, warm: async () => ({
    runVad: async () => { events.push('vad'); return { firstFrame: 0, probs: [1], segments: [{ startSample: 0, endSample: 1 }] }; },
    runAsr: async () => { events.push('asr'); return { text: 'hello', rawText: '<|0.00|> hello', aborted: false, truncated: false }; },
    dispose: async () => events.push('dispose'),
  }), open: async o => { options = o; events.push('open'); return recorder; }, speech: {}, emergency: () => events.push('emergency') };
  return { port, sent, events, recorder, deps, pendingOpen() { deps.open = o => { options = o; events.push('open'); return new Promise(r => { releaseOpen = () => r(recorder); }); }; }, release() { releaseOpen(); }, chunk(samples) { options.onChunk({ samples, sampleRate: 16000, channels: 1 }); } };
}
async function ready(f) { await tick(); assert.deepEqual(f.sent, [{ type: 'ready' }]); }

test('opt-in preparation duration stops before consent and never changes IPC', async () => {
  const { manualIpcTrial } = await load();
  const f = fixture(), samples = [];
  let now = 100;
  const warm = f.deps.warm;
  f.deps.warm = async () => { const models = await warm(); now += 370; return models; };
  const trial = manualIpcTrial({ ...f.deps, timingNow: () => now, onTiming: sample => samples.push(sample) });
  await ready(f);
  now += 5000;
  f.port.emit('message', { type: 'record', maxSeconds: 60 }); await tick();
  f.port.emit('message', { type: 'finish' });
  assert.equal(await trial, 'transcribed');
  assert.deepEqual(samples, [{ stage: 'capture-prepare', durationMs: 370 }]);
  assert.deepEqual(f.sent, [{ type: 'ready' }, { type: 'recording' },
    { type: 'processing', reason: 'manual' }, { type: 'result', text: 'hello' }]);
});

test('missing IPC prevents warm and cue preparation', async () => {
  const { manualIpcTrial } = await load(); const f = fixture(); f.port.connected = false;
  f.deps.warm = () => assert.fail('warm called'); f.deps.startCue = () => assert.fail('cue called');
  await assert.rejects(manualIpcTrial(f.deps), /IPC required/);
});
test('recorder failure while starting suppresses queued cue', async () => {
  const { manualIpcTrial } = await load(); const f = fixture(); let options;
  const open = f.deps.open; f.deps.open = async o => { options = o; return open(o); };
  f.recorder.start = () => { f.events.push('start'); options.onFailure(); };
  f.deps.startCue = () => f.events.push('cue');
  const trial = manualIpcTrial(f.deps); const rejected = assert.rejects(trial); await ready(f);
  f.port.emit('message', { type: 'record', maxSeconds: 60 }); await rejected; assert.ok(!f.events.includes('cue'));
});
test('warm cancellation and failed open never invoke cue', async () => {
  const { manualIpcTrial } = await load();
  for (const mode of ['warm', 'open']) {
    const f = fixture(); let release;
    f.deps.startCue = () => f.events.push('cue');
    if (mode === 'warm') { const warm = f.deps.warm; f.deps.warm = async () => { await new Promise(r => { release = r; }); return warm(); }; }
    else f.deps.open = async () => { throw new Error('open failed'); };
    const trial = manualIpcTrial(f.deps); const rejected = assert.rejects(trial);
    if (mode === 'warm') { f.port.emit('disconnect'); release(); } else { await ready(f); f.port.emit('message', { type: 'record', maxSeconds: 60 }); }
    await rejected; assert.ok(!f.events.includes('cue')); assert.ok(!f.sent.some(x => x.type === 'cue-warning'));
  }
});
test('warning transport failure aborts capture', async () => {
  const { manualIpcTrial } = await load(); const f = fixture();
  f.deps.startCue = () => Promise.reject(new Error('cue'));
  f.port.send = (message, cb) => { f.sent.push(message); cb(message.type === 'cue-warning' ? new Error('transport') : undefined); };
  const trial = manualIpcTrial(f.deps); const rejected = assert.rejects(trial); await ready(f);
  f.port.emit('message', { type: 'record', maxSeconds: 60 }); await rejected;
  assert.ok(!f.sent.some(x => x.type === 'result')); assert.ok(!f.events.includes('vad'));
});
test('cue rejection during processing emits no late warning', async () => {
  const { manualIpcTrial } = await load(); const f = fixture(); let rejectCue, releaseVad, entered;
  const inVad = new Promise(r => { entered = r; }); const warm = f.deps.warm;
  f.deps.warm = async () => ({ ...await warm(), runVad: () => { entered(); return new Promise(r => { releaseVad = () => r({ firstFrame: 0, probs: [0], segments: [] }); }); } });
  f.deps.startCue = () => new Promise((_, reject) => { rejectCue = reject; });
  const trial = manualIpcTrial(f.deps); await ready(f); f.port.emit('message', { type: 'record', maxSeconds: 60 }); await tick();
  f.port.emit('message', { type: 'finish' }); await inVad; rejectCue(new Error('late')); await tick();
  assert.ok(!f.sent.some(x => x.type === 'cue-warning')); releaseVad(); assert.equal(await trial, 'no-speech');
});
test('recording ACK failure never invokes cue', async () => {
  const { manualIpcTrial } = await load(); const f = fixture(); f.deps.startCue = () => f.events.push('cue');
  f.port.send = (message, cb) => { f.sent.push(message); cb(message.type === 'recording' ? new Error('transport') : undefined); };
  const trial = manualIpcTrial(f.deps); const rejected = assert.rejects(trial); await ready(f);
  f.port.emit('message', { type: 'record', maxSeconds: 60 }); await rejected; assert.ok(!f.events.includes('cue'));
});

test('cue follows start and acknowledged recording exactly once', async () => {
  const { manualIpcTrial } = await load(); const f = fixture(); let ack;
  f.port.send = (message, cb) => { f.sent.push(message); if (message.type === 'recording') ack = cb; else cb(); };
  f.deps.startCue = async () => { assert.ok(f.events.includes('start')); f.events.push('cue'); };
  const trial = manualIpcTrial(f.deps); await ready(f); f.port.emit('message', { type: 'record', maxSeconds: 60 }); await tick();
  assert.ok(!f.events.includes('cue')); ack(); await tick(); assert.equal(f.events.filter(x => x === 'cue').length, 1);
  f.port.emit('message', { type: 'finish' }); assert.equal(await trial, 'transcribed');
});
for (const action of ['finish', 'disconnect']) test(`no queued cue if ${action} beats recording ACK`, async () => {
  const { manualIpcTrial } = await load(); const f = fixture(); let ack;
  f.port.send = (message, cb) => { f.sent.push(message); if (message.type === 'recording') ack = cb; else cb(); };
  f.deps.startCue = () => { f.events.push('cue'); };
  const trial = manualIpcTrial(f.deps); const outcome = trial.then(x => x, () => 'failed'); await ready(f);
  f.port.emit('message', { type: 'record', maxSeconds: 60 }); await tick();
  if (action === 'finish') f.port.emit('message', { type: 'finish' }); else f.port.emit('disconnect');
  ack(); assert.equal(await outcome, action === 'finish' ? 'transcribed' : 'failed'); assert.ok(!f.events.includes('cue'));
});
test('cue failure sends strict warning and capture continues', async () => {
  const { manualIpcTrial } = await load(); const f = fixture(); f.deps.startCue = async () => { throw new Error('cue'); };
  const trial = manualIpcTrial(f.deps); await ready(f); f.port.emit('message', { type: 'record', maxSeconds: 60 }); await tick();
  assert.deepEqual(f.sent.at(-1), { type: 'cue-warning' }); f.port.emit('message', { type: 'finish' }); assert.equal(await trial, 'transcribed');
});
test('late cue failure does not send warning after result', async () => {
  const { manualIpcTrial } = await load(); const f = fixture(); let rejectCue;
  f.deps.startCue = () => new Promise((_, reject) => { rejectCue = reject; });
  const trial = manualIpcTrial(f.deps); await ready(f); f.port.emit('message', { type: 'record', maxSeconds: 60 }); await tick();
  f.port.emit('message', { type: 'finish' }); assert.equal(await trial, 'transcribed'); rejectCue(new Error('late')); await tick();
  assert.equal(f.sent.some(x => x.type === 'cue-warning'), false);
});
for (const scenario of ['warmcancel', 'pendingopen', 'startthrows', 'disconnect']) test(`no cue for ${scenario}`, async () => {
  const { manualIpcTrial } = await load(); const f = fixture(); f.deps.startCue = () => f.events.push('cue');
  if (scenario === 'pendingopen' || scenario === 'disconnect') f.pendingOpen();
  if (scenario === 'startthrows') f.recorder.start = () => { throw new Error('start'); };
  const trial = manualIpcTrial(f.deps); const rejected = assert.rejects(trial); await ready(f);
  if (scenario !== 'warmcancel') { f.port.emit('message', { type: 'record', maxSeconds: 60 }); if (scenario !== 'startthrows') await tick(); }
  if (scenario === 'warmcancel' || scenario === 'pendingopen') f.port.emit('message', { type: 'finish' });
  if (scenario === 'disconnect') f.port.emit('disconnect');
  if (scenario === 'pendingopen' || scenario === 'disconnect') f.release();
  await rejected; assert.ok(!f.events.includes('cue'));
});

for (const message of [
  { type: 'record' }, ...[0, 301, NaN, Infinity, '1', 1.5].map(maxSeconds => ({ type: 'record', maxSeconds })),
  { type: 'record', maxSeconds: 1, extra: true },
]) test(`invalid record ${String(message.maxSeconds)} keys=${Object.keys(message).length} fails before open`, async () => {
  const { manualIpcTrial } = await load(); const f = fixture();
  const trial = manualIpcTrial(f.deps); const rejected = assert.rejects(trial);
  await ready(f); f.port.emit('message', message); await rejected;
  assert.deepEqual(f.events, ['dispose']); assert.deepEqual(f.sent, [{ type: 'ready' }]);
});

for (const seconds of [1, 61, 300]) test(`record accepts ${seconds} seconds`, async () => {
  const { manualIpcTrial } = await load(); const f = fixture();
  const trial = manualIpcTrial(f.deps); await ready(f);
  f.port.emit('message', { type: 'record', maxSeconds: seconds }); await tick();
  assert.deepEqual(f.events, ['open', 'start']);
  f.port.emit('message', { type: 'finish' });
  assert.equal(await trial, 'transcribed');
});

test('300 second hard sample boundary discards without inference', async () => {
  const { manualIpcTrial } = await load(); const f = fixture(4816000);
  const trial = manualIpcTrial(f.deps); const rejected = assert.rejects(trial);
  await ready(f); f.port.emit('message', { type: 'record', maxSeconds: 300 }); await rejected;
  assert.deepEqual(f.events, ['open', 'start', 'stop', 'close', 'dispose']);
  assert.deepEqual(f.sent, [{ type: 'ready' }, { type: 'recording' }]);
});

test('300 second capture accepts samples beyond old 60 second cap', async () => {
  const { manualIpcTrial } = await load(); const f = fixture(976000);
  const trial = manualIpcTrial(f.deps); await ready(f);
  f.port.emit('message', { type: 'record', maxSeconds: 300 }); await tick();
  assert.deepEqual(f.events, ['open', 'start']);
  f.port.emit('message', { type: 'finish' });
  assert.equal(await trial, 'transcribed');
});

test('soft sample boundary finishes a valid complete capture with timeout reason', async () => {
  const { manualIpcTrial } = await load(); const f = fixture(16000);
  const trial = manualIpcTrial(f.deps); await ready(f);
  f.port.emit('message', { type: 'record', maxSeconds: 1 });
  assert.equal(await trial, 'transcribed');
  assert.deepEqual(f.sent, [{ type: 'ready' }, { type: 'recording' }, { type: 'processing', reason: 'timeout' }, { type: 'result', text: 'hello' }]);
  assert.deepEqual(f.events, ['open', 'start', 'stop', 'close', 'vad', 'asr', 'dispose']);
});

test('exact configured hard sample boundary discards without inference', async () => {
  const { manualIpcTrial } = await load(); const f = fixture(32000);
  const trial = manualIpcTrial(f.deps); const rejected = assert.rejects(trial);
  await ready(f); f.port.emit('message', { type: 'record', maxSeconds: 1 }); await rejected;
  assert.deepEqual(f.events, ['open', 'start', 'stop', 'close', 'dispose']);
  assert.deepEqual(f.sent, [{ type: 'ready' }, { type: 'recording' }]);
});

for (const first of ['manual', 'timeout']) test(`first finish reason wins: ${first}`, async () => {
  const { manualIpcTrial } = await load(); const f = fixture(first === 'timeout' ? 16000 : 480);
  if (first === 'timeout') {
    const stop = f.recorder.stop.bind(f.recorder);
    f.recorder.stop = async () => { f.port.emit('message', { type: 'finish' }); f.port.emit('message', { type: 'finish' }); return stop(); };
  }
  const trial = manualIpcTrial(f.deps); await ready(f);
  f.port.emit('message', { type: 'record', maxSeconds: 1 });
  if (first === 'manual') { await tick(); f.port.emit('message', { type: 'finish' }); f.chunk(new Float32Array(16000)); f.port.emit('message', { type: 'finish' }); }
  // For the manual-first case the fake's final buffer must include both chunks.
  if (first === 'manual') {
    f.recorder.stop = async () => { f.events.push('stop'); return { samples: new Float32Array(16480), sampleRate: 16000, channels: 1, complete: true, droppedFrames: 0, endReason: { kind: 'stopCalled' } }; };
  }
  assert.equal(await trial, 'transcribed');
  assert.deepEqual(f.sent.at(-2), { type: 'processing', reason: first });
});

for (const action of ['malformed', 'disconnect']) test(`${action} during processing prevents output`, async () => {
  const { manualIpcTrial } = await load(); const f = fixture(); let release, started;
  const inVad = new Promise(resolve => { started = resolve; }); const warm = f.deps.warm;
  f.deps.warm = async () => ({ ...await warm(), runVad: () => { f.events.push('vad'); started(); return new Promise(resolve => { release = () => resolve({ firstFrame: 0, probs: [1], segments: [{ startSample: 0, endSample: 1 }] }); }); } });
  const trial = manualIpcTrial(f.deps); const rejected = assert.rejects(trial);
  await ready(f); f.port.emit('message', { type: 'record', maxSeconds: 60 }); await tick();
  f.port.emit('message', { type: 'finish' }); await inVad;
  if (action === 'disconnect') f.port.emit('disconnect'); else f.port.emit('message', { type: 'finish', extra: true });
  release(); await rejected;
  assert.ok(!f.events.includes('asr')); assert.ok(f.events.includes('dispose'));
  assert.equal(f.sent.some(x => x.type === 'result' || x.type === 'no-speech'), false);
});

test('processing acknowledgement send failure prevents inference', async () => {
  const { manualIpcTrial } = await load(); const f = fixture();
  f.port.send = (message, cb) => { f.sent.push(message); cb(message.type === 'processing' ? new Error('send failed') : undefined); };
  const trial = manualIpcTrial(f.deps); const rejected = assert.rejects(trial, /send failed/);
  await ready(f); f.port.emit('message', { type: 'record', maxSeconds: 60 }); await tick();
  f.port.emit('message', { type: 'finish' }); await rejected;
  assert.deepEqual(f.events, ['open', 'start', 'stop', 'close', 'dispose']);
  assert.deepEqual(f.sent.at(-1), { type: 'processing', reason: 'manual' });
});

test('configured timeout sends processing before inference', async () => {
  const { manualIpcTrial } = await load(); const f = fixture(); f.deps.manualMs = 10;
  const trial = manualIpcTrial(f.deps); await ready(f);
  f.port.emit('message', { type: 'record', maxSeconds: 1 });
  assert.equal(await trial, 'transcribed');
  assert.deepEqual(f.sent, [{ type: 'ready' }, { type: 'recording' }, { type: 'processing', reason: 'timeout' }, { type: 'result', text: 'hello' }]);
});

test('configured manual finish sends processing reason', async () => {
  const { manualIpcTrial } = await load(); const f = fixture();
  const trial = manualIpcTrial(f.deps); await ready(f);
  f.port.emit('message', { type: 'record', maxSeconds: 60 }); await tick();
  f.port.emit('message', { type: 'finish' });
  assert.equal(await trial, 'transcribed');
  assert.deepEqual(f.sent.at(-2), { type: 'processing', reason: 'manual' });
});

test('manual capture does not inherit the legacy target or watchdog recording deadline', async () => {
  const { manualIpcTrial } = await load(); const f = fixture(); f.deps.watchdogMs = 10;
  const trial = manualIpcTrial(f.deps); await ready(f); f.port.emit('message', { type: 'record', maxSeconds: 60 }); await tick();
  f.chunk(new Float32Array(156480)); await new Promise(r => setTimeout(r, 30));
  assert.deepEqual(f.events, ['open', 'start']);
  // Discard because the fake recorder returns only its original chunk.
  f.port.emit('message', { type: 'finish' }); await assert.rejects(trial);
  assert.equal(f.events.includes('emergency'), false); assert.equal(f.events.includes('vad'), false);
});
for (const cap of ['samples', 'wall']) {
  test(`manual ${cap} cap discards capture`, async () => {
    const { manualIpcTrial } = await load(); const f = fixture(cap === 'samples' ? 976000 : 480);
    if (cap === 'wall') {
      f.deps.manualMs = 10; f.deps.hardGraceMs = 10;
      const stop = f.recorder.stop.bind(f.recorder);
      f.recorder.stop = async () => { await new Promise(r => setTimeout(r, 30)); return stop(); };
    }
    const trial = manualIpcTrial(f.deps);
    const rejected = assert.rejects(trial);
    await ready(f); f.port.emit('message', { type: 'record', maxSeconds: 60 }); await tick();
    // A finish must not rescue a capped buffer whose final sample count is otherwise valid.
    if (cap === 'samples') f.port.emit('message', { type: 'finish' });
    await rejected;
    assert.deepEqual(f.events, ['open', 'start', 'stop', 'close', 'dispose']);
    assert.equal(f.sent.some(x => x.type === 'result' || x.type === 'no-speech'), false);
  });
}
for (const samples of [320000, 959999]) test(`manual capture accepts ${samples} samples only after finish`, async () => {
  const { manualIpcTrial } = await load(); const f = fixture(samples);
  const trial = manualIpcTrial(f.deps); await ready(f);
  f.port.emit('message', { type: 'record', maxSeconds: 60 }); await tick();
  assert.deepEqual(f.events, ['open', 'start']);
  f.port.emit('message', { type: 'finish' });
  assert.equal(await trial, 'transcribed');
  assert.deepEqual(f.sent.at(-1), { type: 'result', text: 'hello' });
});
for (const delay of ['async', 'blocking']) test(`manual wall cap covers a ${delay} graceful stop`, async () => {
  const { manualIpcTrial } = await load(); const f = fixture();
  f.deps.manualMs = 20; f.deps.hardGraceMs = 10;
  const stop = f.recorder.stop.bind(f.recorder);
  f.recorder.stop = async () => {
    if (delay === 'async') await new Promise(resolve => setTimeout(resolve, 40));
    else {
      // A synchronous native call can defer the timer callback beyond the deadline.
      const end = performance.now() + 40;
      while (performance.now() < end) {}
    }
    return stop();
  };
  const trial = manualIpcTrial(f.deps);
  const rejected = assert.rejects(trial);
  await ready(f); f.port.emit('message', { type: 'record', maxSeconds: 60 }); await tick();
  f.port.emit('message', { type: 'finish' });
  await rejected;
  assert.deepEqual(f.events, ['open', 'start', 'stop', 'close', 'dispose']);
  assert.equal(f.sent.some(x => x.type === 'result' || x.type === 'no-speech'), false);
});
test('manual no speech returns the strict no-speech message', async () => {
  const { manualIpcTrial } = await load(); const f = fixture(); const warm = f.deps.warm;
  f.deps.warm = async () => ({ ...await warm(), runVad: async () => ({ firstFrame: 0, probs: [0], segments: [] }) });
  const trial = manualIpcTrial(f.deps); await ready(f); f.port.emit('message', { type: 'record', maxSeconds: 60 }); await tick();
  f.port.emit('message', { type: 'finish' }); assert.equal(await trial, 'no-speech');
  assert.deepEqual(f.sent.at(-1), { type: 'no-speech' }); assert.equal(f.events.includes('asr'), false);
});
test('manual IPC handshake uses shared capture and closes before inference', async () => {
  const { manualIpcTrial } = await load(); const f = fixture(); const trial = manualIpcTrial(f.deps);
  await ready(f); f.port.emit('message', { type: 'record', maxSeconds: 60 }); await tick();
  assert.deepEqual(f.sent, [{ type: 'ready' }, { type: 'recording' }]);
  f.port.emit('message', { type: 'finish' }); f.port.emit('message', { type: 'finish' });
  assert.equal(await trial, 'transcribed');
  assert.deepEqual(f.sent.at(-1), { type: 'result', text: 'hello' });
  assert.deepEqual(f.events, ['open', 'start', 'stop', 'close', 'vad', 'asr', 'dispose']);
});
test('finish during pending open closes without starting', async () => {
  const { manualIpcTrial } = await load(); const f = fixture(); f.pendingOpen(); const trial = manualIpcTrial(f.deps);
  await ready(f); f.port.emit('message', { type: 'record', maxSeconds: 60 }); await tick();
  f.port.emit('message', { type: 'finish' }); f.port.emit('message', { type: 'finish' }); f.release();
  await assert.rejects(trial); assert.deepEqual(f.events, ['open', 'close', 'dispose']); assert.deepEqual(f.sent, [{ type: 'ready' }]);
});
for (const phase of ['open', 'stop', 'close']) {
  test(`manual watchdog bounds pending ${phase}`, async () => {
    const { manualIpcTrial } = await load(); const f = fixture(); let release;
    if (phase === 'open') { f.pendingOpen(); release = () => f.release(); }
    else {
      const original = f.recorder[phase].bind(f.recorder);
      f.recorder[phase] = () => new Promise(resolve => { release = async () => resolve(await original()); });
    }
    f.deps.watchdogMs = 10; f.deps.emergency = () => { f.events.push('emergency'); release(); };
    const trial = manualIpcTrial(f.deps); await ready(f); f.port.emit('message', { type: 'record', maxSeconds: 60 });
    if (phase !== 'open') { await tick(); f.port.emit('message', { type: 'finish' }); }
    await assert.rejects(trial); assert.ok(f.events.includes('emergency')); assert.ok(!f.events.includes('vad'));
  });
}
test('finish before record cancels without open', async () => {
  const { manualIpcTrial } = await load(); const f = fixture(); const trial = manualIpcTrial(f.deps);
  await ready(f); f.port.emit('message', { type: 'finish' }); await assert.rejects(trial);
  assert.deepEqual(f.events, ['dispose']);
});
test('extension and child interoperate over asynchronous fake IPC without dialog or submission', { timeout: 2000 }, async () => {
  const { manualIpcTrial } = await load();
  const { install } = await import('../voice-review.ts');
  const f = fixture(); const child = new EventEmitter(); child.connected = true;
  const events = {}, shortcuts = {}, writes = [], notices = [], flags = {};
  let input, worker, widget;
  const pi = { on: (name, handler) => { events[name] = handler; }, registerFlag: (name, options) => { flags[name] = options.default; }, getFlag: name => flags[name], registerCommand() {}, registerShortcut: (key, entry) => { shortcuts[key] = entry.handler; }, sendUserMessage() { assert.fail('submission forbidden'); }, sendMessage() { assert.fail('submission forbidden'); } };
  const ctx = { mode: 'tui', hasUI: true, isIdle: () => true, hasPendingMessages: () => false,
    sessionManager: { getSessionId: () => 'ipc-session', getLeafId: () => 'ipc-leaf' },
    ui: { getEditorText: () => writes.at(-1) || '', setEditorText: text => writes.push(text), setStatus() {}, setWidget: (key, lines) => { assert.equal(key, 'voice-review'); widget = lines; }, notify: text => notices.push(text), select() { assert.fail('hotkey must not show dialog'); }, onTerminalInput: handler => { input = handler; return () => { input = null; }; } } };
  child.send = (message, cb) => queueMicrotask(() => { f.port.emit('message', message); cb?.(); });
  child.kill = () => { f.port.connected = false; f.port.emit('disconnect'); return true; };
  f.port.send = (message, cb) => queueMicrotask(() => { f.sent.push(message); child.emit('message', message); cb(); });
  const acknowledged = new Promise(resolve => child.on('message', message => { if (message.type === 'recording') resolve(); }));
  const closed = new Promise(resolve => child.once('close', resolve));
  install(pi, { spawn: (_exe, args) => {
    assert.deepEqual(args.slice(1), ['--pi-ipc-manual']);
    worker = manualIpcTrial(f.deps).then(() => child.emit('close', 0, null), () => child.emit('close', 1, null));
    return child;
  } });
  await events.session_start({}, ctx);
  try {
    shortcuts.f6(ctx); await acknowledged;
    assert.deepEqual(writes, []);
    assert.match(widget[0], /^Listening/);
    assert.deepEqual(input('\x1b[18~'), { consume: true });
    await closed; await worker;
    assert.deepEqual(widget, ['Voice draft ready — the response will be read (Esc: text only)']);
    assert.deepEqual(writes, ['hello']);
    assert.deepEqual(f.events, ['open', 'start', 'stop', 'close', 'vad', 'asr', 'dispose']);
  } finally { events.session_shutdown({}, ctx); }
});
for (const action of ['malformed', 'out-of-order', 'disconnect']) {
  test(`${action} fails closed while recording`, async () => {
    const { manualIpcTrial } = await load(); const f = fixture(); const trial = manualIpcTrial(f.deps);
    await ready(f); f.port.emit('message', { type: 'record', maxSeconds: 60 }); await tick();
    if (action === 'disconnect') f.port.emit('disconnect');
    else f.port.emit('message', action === 'malformed' ? { type: 'finish', extra: 1 } : { type: 'record' });
    await assert.rejects(trial); assert.deepEqual(f.events, ['open', 'start', 'stop', 'close', 'dispose']);
    assert.equal(f.sent.some(x => x.type === 'result' || x.type === 'no-speech'), false);
  });
}
