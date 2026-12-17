const { test } = require('node:test');
const assert = require('node:assert/strict');

const load = () => import('../spike/stt-mic.mjs');
function fixture(opts = {}) {
  const events = []; let options;
  const pcm = new Float32Array(opts.samples ?? 156480);
  if (opts.nan) pcm[0] = NaN;
  const recorder = {
    isClosed: false,
    start() { events.push('start'); if (opts.startThrows) throw Error('start'); queueMicrotask(() => { options.onChunk({ samples: pcm, sampleRate: 16000, channels: 1 }); if (opts.failure) options.onFailure(new Error('failed')); }); },
    async stop() { events.push('stop'); if (opts.stopThrows) throw Error('stop'); return { samples: pcm, sampleRate: 16000, channels: 1, complete: !opts.incomplete, droppedFrames: opts.dropped || 0, endReason: { kind: opts.reason || 'stopCalled' } }; },
    async close() { events.push('close'); if (opts.lateFailure) options.onFailure(new Error('late')); this.isClosed = !opts.notClosed; },
  };
  const deps = {
    confirm: async () => { events.push('confirm'); return !opts.cancel; },
    warm: async () => { events.push('warm'); return { runVad: async () => { events.push('vad'); return { firstFrame: 0, probs: [1], segments: [{ startSample: 0, endSample: 1 }] }; }, runAsr: async () => { events.push('asr'); return { text: 'hello', rawText: '<|0.00|> hello', aborted: false, truncated: false }; }, dispose: async () => events.push('dispose') }; },
    open: async o => { events.push('open'); options = o; if (opts.openThrows) throw Error('open'); return recorder; },
    speech: { sampleRate: 16000, channels: 'mono', framesPerChunk: 480 },
    output: text => events.push(text), emergency: () => events.push('emergency'),
  };
  return { events, deps, recorder };
}
test('manual soft timer policy honors configured duration and injected shorter limit', async () => {
  const { manualSoftMs, createManualControl } = await load();
  assert.equal(createManualControl().maxSeconds, 60);
  assert.equal(manualSoftMs(1), 1000);
  assert.equal(manualSoftMs(60), 60000);
  assert.equal(manualSoftMs(300), 300000);
  assert.equal(manualSoftMs(300, 10), 10);
});
test('manual finish after recording ACK stops and closes before ASR', async () => {
  const { runTrial, createManualControl } = await load();
  assert.equal(typeof createManualControl, 'function');
  const f = fixture({ samples: 480 });
  const control = createManualControl();
  f.deps.manual = control;
  f.deps.onRecording = () => { f.events.push('recording'); queueMicrotask(() => control.finish()); };
  await runTrial(f.deps);
  assert.deepEqual(f.events, ['warm', 'confirm', 'open', 'start', 'recording', 'stop', 'close', 'vad', 'asr', '"hello"', 'dispose']);
});
test('timing is inert by default and cannot disrupt capture, disposal or a failed warmup', async () => {
  const { runTrial } = await load();
  for (const mode of ['disabled', 'sink', 'clock', 'backwards', 'invalid', 'warm']) {
    const f = fixture({ cancel: true });
    let calls = 0, emitted = 0;
    f.deps.timingNow = () => {
      calls++;
      if (mode === 'clock') throw Error('clock failed');
      if (mode === 'invalid') return NaN;
      return mode === 'backwards' ? 100 - calls : calls;
    };
    if (mode !== 'disabled') f.deps.onTiming = () => { emitted++; throw Error('observer failed'); };
    if (mode === 'warm') {
      f.deps.warm = async () => { throw Error('warm failed'); };
      await assert.rejects(runTrial(f.deps), /warm failed/);
      assert.deepEqual(f.events, []);
    } else {
      assert.equal(await runTrial(f.deps), 'cancelled');
      assert.deepEqual(f.events, ['warm', 'confirm', 'dispose']);
    }
    if (mode === 'disabled') assert.equal(calls, 0);
    assert.equal(emitted, mode === 'sink' ? 1 : 0, mode);
  }
});
test('warm, consent, capture, close, then process', async () => {
  const { runTrial } = await load(); const f = fixture(); await runTrial(f.deps);
  assert.deepEqual(f.events, ['warm', 'confirm', 'open', 'start', 'stop', 'close', 'vad', 'asr', '"hello"', 'dispose']);
});
test('cancel never opens', async () => {
  const { runTrial } = await load(); const f = fixture({ cancel: true }); await runTrial(f.deps);
  assert.deepEqual(f.events, ['warm', 'confirm', 'dispose']);
});
for (const opts of [{ samples: 160001 }, { nan: true }, { failure: true }, { lateFailure: true }, { incomplete: true }, { dropped: 1 }, { reason: 'recorderFailed' }, { notClosed: true }, { startThrows: true }, { stopThrows: true }]) {
  test(`fails closed ${JSON.stringify(opts)}`, async () => {
    const { runTrial } = await load(); const f = fixture(opts); await assert.rejects(runTrial(f.deps));
    assert.ok(f.events.includes('close')); assert.ok(!f.events.includes('vad')); assert.ok(!f.events.includes('asr')); assert.ok(f.events.includes('dispose'));
  });
}
test('wall clock stops a short but valid capture before inference', async () => {
  const { runTrial } = await load(); const f = fixture({ samples: 480 });
  f.deps.captureMs = 5; f.deps.watchdogMs = 50; f.deps.watchdogRef = true;
  await runTrial(f.deps);
  assert.deepEqual(f.events, ['warm', 'confirm', 'open', 'start', 'stop', 'close', 'vad', 'asr', '"hello"', 'dispose']);
});
test('no speech is explicitly distinguished, without ASR', async () => {
  const { runTrial } = await load(); const f = fixture(); const warm = f.deps.warm;
  f.deps.warm = async () => ({ ...await warm(), runVad: async () => ({ firstFrame: 0, probs: [0], segments: [] }) });
  await runTrial(f.deps);
  assert.deepEqual(f.events, ['warm', 'confirm', 'open', 'start', 'stop', 'close', 'no speech', 'dispose']);
});
test('failed open disposes without processing', async () => {
  const { runTrial } = await load(); const f = fixture({ openThrows: true }); await assert.rejects(runTrial(f.deps));
  assert.deepEqual(f.events, ['warm', 'confirm', 'open', 'dispose']);
});
test('abort during pending open waits for and closes late recorder', async () => {
  const { runTrial } = await load(); const f = fixture(); const controller = new AbortController(); let release;
  f.deps.signal = controller.signal; f.deps.open = () => { f.events.push('open'); return new Promise(r => { release = r; }); };
  const trial = runTrial(f.deps); await new Promise(r => setImmediate(r)); controller.abort();
  assert.deepEqual(f.events, ['warm', 'confirm', 'open']); release(f.recorder);
  await assert.rejects(trial); assert.deepEqual(f.events, ['warm', 'confirm', 'open', 'close', 'dispose']);
});
test('abort during capture stops and closes without processing', async () => {
  const { runTrial } = await load(); const f = fixture(); const controller = new AbortController();
  f.deps.signal = controller.signal;
  f.recorder.start = () => { f.events.push('start'); queueMicrotask(() => controller.abort()); };
  await assert.rejects(runTrial(f.deps));
  assert.deepEqual(f.events, ['warm', 'confirm', 'open', 'start', 'stop', 'close', 'dispose']);
});
for (const phase of ['stop', 'close']) {
  test(`watchdog covers pending ${phase}`, async () => {
    const { runTrial } = await load(); const f = fixture(); let release;
    const original = f.recorder[phase].bind(f.recorder);
    f.recorder[phase] = () => new Promise(resolve => { release = async () => resolve(await original()); });
    f.deps.watchdogMs = 10; f.deps.watchdogRef = true;
    f.deps.emergency = () => { f.events.push('emergency'); release(); };
    await assert.rejects(runTrial(f.deps), /timed out/);
    assert.ok(f.events.includes('emergency')); assert.ok(f.events.indexOf('emergency') < f.events.indexOf(phase));
    assert.ok(!f.events.includes('asr'));
  });
}
test('watchdog fires while open is pending, without abandoning late open', async () => {
  const { runTrial } = await load(); const f = fixture(); let release; const controller = new AbortController();
  f.deps.signal = controller.signal; f.deps.open = () => new Promise(r => { release = r; });
  f.deps.watchdogMs = 10; f.deps.watchdogRef = true; f.deps.emergency = () => { f.events.push('emergency'); release(f.recorder); };
  await assert.rejects(runTrial(f.deps)); assert.deepEqual(f.events, ['warm', 'confirm', 'emergency', 'close', 'dispose']);
});
