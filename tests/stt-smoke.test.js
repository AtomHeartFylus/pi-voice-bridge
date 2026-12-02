const { test, before } = require('node:test');
const assert = require('node:assert/strict');
let vadGate, validateModel;
before(async () => { ({ vadGate, validateModel } = await import('../spike/stt-smoke.mjs')); });

const pcm = new Float32Array(32);
const result = segments => ({ firstFrame: 0, probs: [0.1, 0.8], segments });
const transcript = { text: 'ciao', aborted: false, truncated: false };

const model = (role, extra) => ({ backend: 'CPU', device: { deviceType: 'cpu' }, roles: [role], ...extra });
test('role-specific metadata validates without accessing VAD capabilities', () => {
  const vad = model('vad', { vadInfo: { sampleRate: 16000, frameSamples: 512 } });
  Object.defineProperty(vad, 'capabilities', { get() { throw new Error('ASR-only getter'); } });
  assert.doesNotThrow(() => validateModel('vad', vad));
  assert.doesNotThrow(() => validateModel('asr', model('asr', { capabilities: { nativeSampleRate: 16000, languages: ['it'] } })));
  for (const bad of [
    { ...vad, roles: ['asr'] }, { ...vad, backend: 'vulkan' },
    { ...vad, device: { deviceType: 'gpu' } },
    { ...vad, vadInfo: { sampleRate: 8000, frameSamples: 512 } },
    { ...vad, vadInfo: { sampleRate: 16000, frameSamples: 256 } },
  ]) assert.throws(() => validateModel('vad', bad));
  for (const caps of [{ nativeSampleRate: 8000, languages: ['it'] }, { nativeSampleRate: 16000, languages: ['en'] }])
    assert.throws(() => validateModel('asr', model('asr', { capabilities: caps })));
  const broken = model('vad', {});
  Object.defineProperty(broken, 'vadInfo', { get() { throw new Error('native VAD error'); } });
  assert.throws(() => validateModel('vad', broken), /native VAD error/);
});

test('silence never invokes ASR', async () => {
  let calls = 0;
  const out = await vadGate(pcm, async p => { assert.equal(p, pcm); return result([]); }, async () => { calls++; });
  assert.equal(out.speech, false);
  assert.equal(calls, 0);
});

test('valid sample-index segment gates ASR using the same PCM', async () => {
  let calls = 0;
  const out = await vadGate(pcm, async () => result([{ startSample: 0, endSample: pcm.length }]), async p => {
    calls++; assert.equal(p, pcm); return transcript;
  });
  assert.equal(calls, 1);
  assert.equal(out.asr, transcript);
});

test('invalid VAD and thrown VAD fail closed', async () => {
  const invalid = [null, {}, { firstFrame: 1, probs: [0], segments: [] },
    { firstFrame: 0, probs: [NaN], segments: [] },
    result([{ startSample: -1, endSample: 2 }]), result([{ startSample: 1, endSample: 1 }]),
    result([{ startSample: 0, endSample: 33 }]), result([{ startSample: 0.5, endSample: 2 }])];
  let calls = 0;
  for (const bad of invalid) await assert.rejects(vadGate(pcm, async () => bad, async () => { calls++; }));
  await assert.rejects(vadGate(pcm, async () => { throw new Error('VAD failed'); }, async () => { calls++; }), /VAD failed/);
  assert.equal(calls, 0);
});

test('ASR errors or incomplete results are failures', async () => {
  const vad = async () => result([{ startSample: 1, endSample: 2 }]);
  await assert.rejects(vadGate(pcm, vad, async () => { throw new Error('ASR failed'); }), /ASR failed/);
  for (const bad of [null, {}, { text: 'x', aborted: true, truncated: false }, { text: 'x', aborted: false, truncated: true }]) {
    await assert.rejects(vadGate(pcm, vad, async () => bad));
  }
});
