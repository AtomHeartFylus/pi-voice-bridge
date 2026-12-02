const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawn } = require('node:child_process');
const fixture = path.resolve(__dirname, 'fixtures/tts-contract-adapter.mjs');
const literal = 'arg with spaces ;$(not-a-command)';
const text = 'Hello 世界 — café';
const segments = ['Prima café', 'Second 世界'];
const options = { voice: 'fixture-voice', language: 'ja', nested: { level: 2 } };
function deadline(promise) {
  let timer; return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(Error('TTS fixture deadline')), 5000); })]).finally(() => clearTimeout(timer));
}
async function harness(t, scenario = 'valid', batch = false, missing = false) {
  const api = await import('../spike/response-speech.mjs');
  const absent = path.resolve(__dirname, 'fixtures/nonexistent-reference-engine');
  const env = { SystemRoot: process.env.SystemRoot || process.env.SYSTEMROOT || 'C:\\Windows', PI_VOICE_TTS_COMMAND: missing ? path.join(absent, 'missing-tts.exe') : process.execPath,
    PI_VOICE_TTS_ARGS: JSON.stringify([fixture, '--scenario', scenario, '--literal', literal]), PI_VOICE_TTS_OPTIONS: JSON.stringify(options),
    PI_VOICE_STT_RUNTIME: absent, PI_VOICE_STT_MODELS: absent, PI_VOICE_STT_ADAPTER: path.join(absent, 'stt.mjs'), PI_VOICE_KOKORO_DIR: absent, PI_VOICE_PYTHON: path.join(absent, 'python.exe'),
    NODE_OPTIONS: '--no-warnings', OPENAI_API_KEY: 'C6_PARENT_SECRET' };
  if (scenario === 'no-options') delete env.PI_VOICE_TTS_OPTIONS;
  const observed = { launches: [], states: [], progress: [], closed: false, stdout: '', stderr: '', stderrBytes: 0 };
  const assertFixtureHealthy = () => {
    if (observed.stderr.includes('C6_FIXTURE_ASSERTION_FAILED') || observed.nativeClose?.code === 86) throw Error('C6 fixture assertion failed (not an adapter protocol result)');
    assert.ok(observed.stderrBytes <= 4096, 'Fixture diagnostics exceeded their bound');
  };
  let child, nativeClosed, resolveSpeaking, resolveDone;
  const speaking = new Promise(resolve => { resolveSpeaking = resolve; }), done = new Promise(resolve => { resolveDone = resolve; });
  const deps = { env, onState: state => { observed.states.push(state); if (state === 'speaking') resolveSpeaking(); }, onProgress: count => observed.progress.push(count),
    spawn(command, args, spec) {
      observed.launches.push({ command, args, spec });
      // Test-only stderr observation distinguishes fixture assertions from
      // intentional protocol errors; production's stderr spec stays unchanged.
      child = spawn(command, args, { ...spec, stdio: ['pipe', 'pipe', 'pipe'] });
      child.stderr.on('data', chunk => { observed.stderrBytes += chunk.length; observed.stderr = (observed.stderr + chunk.toString('utf8')).slice(0, 4096); });
      let error;
      nativeClosed = new Promise(resolve => child.once('close', (code, signal) => { observed.closed = true; observed.nativeClose = { code, signal, error: error ?? null }; resolve(observed.nativeClose); }));
      child.once('error', value => { error = value.code || value.name; });
      child.stdout.on('data', chunk => { observed.stdout += chunk.toString('utf8'); if (observed.stdout.includes('{"type":"done"}\n')) resolveDone(); });
      const end = child.stdin.end.bind(child.stdin);
      child.stdin.end = (bytes, ...rest) => { observed.request = JSON.parse(bytes.toString('utf8')); observed.payloadBytes = bytes.length; return end(bytes, ...rest); };
      return child;
    } };
  const ticket = batch ? api.startSpeechSegments(segments, deps) : api.startSpeech(text, deps);
  t.after(async () => {
    if (!observed.closed) child.kill(); // Owned direct fixture only, no descendants.
    await deadline(nativeClosed); await deadline(ticket.closed); assertFixtureHealthy();
  });
  const result = async () => { const value = await deadline(ticket.closed); await deadline(nativeClosed); assertFixtureHealthy(); return value; };
  return { api, ticket, observed, nativeClosed, speaking, done, result };
}

test('real custom TTS receives structured Unicode through EOF, literal argv and a minimal environment', async t => {
  const f = await harness(t);
  assert.equal(f.api.speechBusy(), true);
  assert.deepEqual(await f.result(), { ok: true, reason: 'completed' });
  assert.equal(f.observed.closed, true); assert.deepEqual(await deadline(f.nativeClosed), { code: 0, signal: null, error: null });
  assert.deepEqual(f.observed.request, { text, options }); assert.ok(f.observed.payloadBytes <= 32768);
  const [launch] = f.observed.launches; assert.equal(f.observed.launches.length, 1);
  assert.equal(launch.command, process.execPath); assert.deepEqual(launch.args, [fixture, '--scenario', 'valid', '--literal', literal]);
  assert.equal(launch.spec.shell, false); assert.equal(launch.spec.stdio[2], 'ignore'); assert.equal(launch.spec.env.OPENAI_API_KEY, undefined); assert.equal(launch.spec.env.NODE_OPTIONS, undefined);
  assert.ok(Object.keys(launch.spec.env).every(key => ['SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'PATH'].includes(key)));
  assert.deepEqual(f.observed.states, ['synthesizing', 'speaking']); assert.equal(f.api.speechBusy(), false);
});
test('actual custom request omits options when none are configured', async t => {
  const f = await harness(t, 'no-options');
  assert.deepEqual(await f.result(), { ok: true, reason: 'completed' });
  assert.deepEqual(f.observed.request, { text }); assert.equal(f.observed.closed, true);
});
test('real segmented TTS acknowledges each ordered multilingual segment', async t => {
  const f = await harness(t, 'segmented', true);
  assert.deepEqual(await f.result(), { ok: true, reason: 'completed', completedSegments: 2 });
  assert.deepEqual(f.observed.request, { segments, options }); assert.deepEqual(f.observed.progress, [1, 2]); assert.equal(f.observed.closed, true);
});
test('observed done status cannot release the slot before actual delayed child close', async t => {
  const f = await harness(t, 'delayed-close'); await deadline(f.done);
  assert.equal(f.observed.closed, false); assert.equal(f.api.speechBusy(), true);
  let competingSpawns = 0;
  assert.throws(() => f.api.startSpeech('competing', { env: { PI_VOICE_TTS_COMMAND: process.execPath }, spawn() { competingSpawns++; throw Error('Unexpected competing launch'); } }), /busy/);
  assert.equal(competingSpawns, 0); assert.equal(f.observed.launches.length, 1);
  assert.deepEqual(await f.result(), { ok: true, reason: 'completed' }); assert.equal(f.observed.closed, true); assert.equal(f.api.speechBusy(), false);
});
test('actual malformed protocol and nonzero exit are rejected without retry', async t => {
  for (const scenario of ['wrong-order', 'extra-field', 'malformed', 'trailing', 'error-nonzero']) {
    const f = await harness(t, scenario), result = await f.result();
    assert.equal(result.ok, false, scenario); assert.equal(result.reason, scenario.startsWith('error-') || scenario === 'trailing' ? 'error' : 'protocol', scenario);
    assert.equal(f.observed.launches.length, 1); assert.equal(f.observed.closed, true); assert.equal(f.api.speechBusy(), false);
    if (scenario === 'trailing') { assert.ok(f.observed.stdout.endsWith('{"type":"done"')); assert.equal(f.observed.nativeClose.code, 0, 'Incomplete stdout must fail even after normal exit'); }
    if (scenario === 'error-nonzero') { assert.equal(f.observed.nativeClose.code, 9); assert.match(f.observed.stdout, /"type":"done"/); }
  }
});
test('explicit adapter error frame is rejected even if remaining protocol and close would succeed', async t => {
  const f = await harness(t, 'error-status'), result = await f.result();
  assert.deepEqual(result, { ok: false, reason: 'error' }); assert.match(f.observed.stdout, /"type":"error"/);
  assert.equal(f.observed.launches.length, 1); assert.equal(f.observed.closed, true); assert.equal(f.api.speechBusy(), false);
});
test('cancel after actual speaking waits for native child close and permits no premature reuse', async t => {
  const f = await harness(t, 'hold-speaking'); await deadline(f.speaking); assert.equal(f.observed.closed, false);
  const stopping = f.ticket.stop(); assert.equal(f.api.speechBusy(), true);
  assert.equal(await deadline(stopping), true); await deadline(f.nativeClosed);
  assert.equal(f.observed.closed, true); assert.notEqual(f.observed.nativeClose.code, 13, 'Unsettled top-level await is not a held playback fixture');
  assert.deepEqual(await f.result(), { ok: false, reason: 'cancelled' }); assert.equal(f.api.speechBusy(), false);
});
test('a missing selected command fails once without attempting reference fallback', async t => {
  const f = await harness(t, 'valid', false, true);
  assert.deepEqual(await f.result(), { ok: false, reason: 'error' });
  assert.equal(f.observed.launches.length, 1); assert.match(f.observed.launches[0].command, /missing-tts\.exe$/); assert.equal(f.api.speechBusy(), false);
});
