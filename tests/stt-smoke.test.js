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

// ---- Portable CLI contract: explicit inputs, effect-free validation, injected seams (no real audio/model/native code) ----
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const SMOKE = path.join(__dirname, '../spike/stt-smoke.mjs');
const smoke = () => import('../spike/stt-smoke.mjs');
const ABS = process.platform === 'win32' ? 'C:\\tools\\' : '/tools/';
const good = ['--audio', `${ABS}clip.wav`, '--expect', 'hello world', '--ffmpeg', `${ABS}ffmpeg.exe`];
const forbidden = name => () => { throw new Error(`${name} must not be called`); };
const forbiddenDeps = () => ({ spawn: forbidden('spawn'), verify: forbidden('verify'), load: forbidden('load'), checkLib: forbidden('checkLib'), env: { PI_VOICE_STT_RUNTIME: 'relative-would-throw' } });

test('parseArgs accepts explicit values, equals form and documents the language default', async () => {
  const { parseArgs, DEFAULT_LANGUAGE, USAGE } = await smoke();
  assert.equal(DEFAULT_LANGUAGE, 'it');
  assert.match(USAGE, /default: it/);
  assert.deepEqual(parseArgs(good), { help: false, audio: `${ABS}clip.wav`, expect: 'hello world', ffmpeg: `${ABS}ffmpeg.exe`, language: 'it' });
  const equals = parseArgs([`--audio=${ABS}a.wav`, '--expect=--dash', `--ffmpeg=${ABS}ff`, '--language=en-US']);
  assert.deepEqual([equals.audio, equals.expect, equals.language], [`${ABS}a.wav`, '--dash', 'en-US']);
  assert.equal(parseArgs([...good, '--language', 'en']).language, 'en');
});

test('parseArgs rejects missing, relative, duplicate, unknown and malformed input', async () => {
  const { parseArgs, UsageError } = await smoke();
  const without = flag => { const copy = [...good]; copy.splice(copy.indexOf(flag), 2); return copy; };
  const replace = (flag, value) => { const copy = [...good]; copy[copy.indexOf(flag) + 1] = value; return copy; };
  const bad = [
    [], ['--audio'], ['positional'], without('--audio'), without('--expect'), without('--ffmpeg'),
    replace('--audio', 'clip.wav'), replace('--ffmpeg', 'ffmpeg'), replace('--audio', `${ABS}a\u0000b`),
    replace('--expect', ''), replace('--expect', '   '), replace('--expect', 'x'.repeat(4097)), replace('--expect', 'a\u0007b'),
    replace('--audio', '--expect'), [...good, '--audio', `${ABS}other.wav`], [...good, '--unknown', '1'], [...good, 'extra'],
    [...good, '--language', ''], [...good, '--language', 'it; rm'], [...good, '--language', 'x'.repeat(33)], ['-x'], [null],
  ];
  for (const argv of bad) assert.throws(() => parseArgs(argv), UsageError, JSON.stringify(argv));
});

test('help and invalid arguments perform no runtime, file, native or process operation', async () => {
  const { main, USAGE } = await smoke();
  const cases = [[['--help'], 0], [['-h'], 0], [[...good, '--help'], 0], [[], 2], [['--audio', 'relative.wav'], 2], [[...good, '--bogus'], 2]];
  for (const [argv, code] of cases) {
    let out = '', err = '';
    const exit = await main(argv, { ...forbiddenDeps(), out: t => { out += t; }, err: t => { err += t; } });
    assert.equal(exit, code, JSON.stringify(argv));
    if (code === 0) assert.deepEqual([out, err], [USAGE, '']); else assert.deepEqual([out, /^stt-smoke: /.test(err)], ['', true]);
  }
});

// Restrict the subprocess even when this test is replayed against an older CLI
// that ignores --help. Argument intent is not an execution boundary: deny child
// processes, addons, writes and reads outside the reviewed JS modules. This is
// Node API confinement for trusted regression code, not an OS security sandbox.
function confinedCLI(cwd, args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    ['SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'PATH', 'PATHEXT', 'COMSPEC'].includes(key.toUpperCase())));
  env.PI_VOICE_STT_RUNTIME = path.join(cwd, 'missing-runtime');
  return spawnSync(process.execPath, ['--permission', `--allow-fs-read=${path.dirname(SMOKE)}`, ...args],
    { cwd, encoding: 'utf8', timeout: 20000, shell: false, env });
}

test('CLI confinement actually denies fixture reads, writes, child processes and native addons', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'stt-smoke-confinement-'));
  try {
    const canary = path.join(cwd, 'canary.txt'); fs.writeFileSync(canary, 'not private audio');
    const check = confinedCLI(cwd, ['-e', `
      const assert = require('node:assert/strict');
      const fs = require('node:fs');
      const child = require('node:child_process');
      const file = ${JSON.stringify(canary)};
      for (const scope of ['child', 'addons', 'worker', 'wasi']) assert.equal(process.permission.has(scope), false, scope);
      assert.equal(process.permission.has('fs.read', file), false);
      assert.equal(process.permission.has('fs.write', file), false);
      assert.throws(() => fs.readFileSync(file), { code: 'ERR_ACCESS_DENIED' });
      assert.throws(() => fs.writeFileSync(file, 'changed'), { code: 'ERR_ACCESS_DENIED' });
      assert.throws(() => child.spawnSync(process.execPath, ['-e', 'process.exit(0)']), { code: 'ERR_ACCESS_DENIED' });
      process.stdout.write('confinement enforced');
    `]);
    assert.ifError(check.error); assert.equal(check.signal, null);
    assert.equal(check.status, 0, check.stderr); assert.equal(check.stdout, 'confinement enforced');
    assert.equal(fs.readFileSync(canary, 'utf8'), 'not private audio');
  } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
});

test('confined CLI process: --help exits 0 and no-args/invalid args exit 2 without creating anything', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'stt-smoke-cli-'));
  try {
    const run = args => confinedCLI(cwd, [SMOKE, ...args]);
    const help = run(['--help']);
    assert.deepEqual([help.status, help.stderr], [0, '']);
    assert.match(help.stdout, /--audio .*--expect .*--ffmpeg/s);
    const none = run([]);
    assert.equal(none.status, 2); assert.equal(none.stdout, ''); assert.match(none.stderr, /--audio is required/);
    const relative = run(['--audio', 'clip.wav', '--expect', 'x', '--ffmpeg', 'ffmpeg']);
    assert.equal(relative.status, 2); assert.match(relative.stderr, /absolute path/);
    assert.deepEqual(fs.readdirSync(cwd), []);
  } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
});

function fixture(t, { language = 'it', text = 'hello world', speech = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stt-smoke-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const runtime = path.join(dir, 'runtime'), models = path.join(dir, 'models');
  const lib = path.join(runtime, 'node_modules/@transcribe-cpp/win32-x64-cpu-vulkan');
  fs.mkdirSync(lib, { recursive: true }); fs.mkdirSync(models);
  fs.writeFileSync(path.join(lib, 'transcribe.dll'), '');
  const audio = path.join(dir, 'clip.wav'), ffmpeg = path.join(dir, 'ffmpeg.exe');
  fs.writeFileSync(audio, 'not audio'); fs.writeFileSync(ffmpeg, 'not ffmpeg');
  const events = [], disposed = [];
  const pcm = Buffer.alloc(4 * 64); for (let i = 0; i < 64; i++) pcm.writeFloatLE(0.25, i * 4);
  const mkModel = (role, extra) => ({ backend: 'cpu', device: { deviceType: 'cpu' }, roles: [role], dispose() { disposed.push(role); }, ...extra });
  const asr = mkModel('asr', { capabilities: { nativeSampleRate: 16000, languages: [language] }, transcribe(p, o) { events.push(['asr', o]); return { text, rawText: `<|0|>${text}`, aborted: false, truncated: false }; } });
  const vad = mkModel('vad', { vadInfo: { sampleRate: 16000, frameSamples: 512 }, createVadSession: () => ({
    run: p => ({ firstFrame: 0, probs: [0.5], segments: p.some(x => x !== 0) && speech ? [{ startSample: 0, endSample: p.length }] : [] }),
    dispose() { disposed.push('session'); } }) });
  const transcribe = { artifactDir: () => lib, libraryPath: () => path.join(lib, 'transcribe.dll'),
    TranscribeModel: { async load(file, o) { events.push(['load', path.basename(file), o]); return /whisper/.test(file) ? asr : vad; } } };
  const deps = { env: { PI_VOICE_STT_RUNTIME: runtime, PI_VOICE_STT_MODELS: models }, log() {},
    spawn: (...a) => { events.push(['spawn', ...a]); return { status: 0, stdout: pcm, stderr: Buffer.alloc(0) }; },
    verify: async (...a) => { events.push(['verify', ...a]); },
    load: async r => { events.push(['import', r]); return transcribe; } };
  return { dir, runtime, models, lib, audio, ffmpeg, events, disposed, deps, transcribe, options: { audio, ffmpeg, expect: text, language } };
}

test('runSmoke uses explicit ffmpeg/audio, configured runtime/models and reference integrity before native load', async t => {
  const { runSmoke, REFERENCE_MODELS, FFMPEG_MAX_OUTPUT_BYTES, FFMPEG_TIMEOUT_MS } = await smoke();
  const f = fixture(t);
  const result = await runSmoke(f.options, f.deps);
  assert.deepEqual(result, { match: true, text: 'hello world' });
  assert.deepEqual(f.events.map(e => e[0]), ['spawn', 'verify', 'verify', 'import', 'load', 'load', 'asr']);
  const [, command, args, spawnOptions] = f.events[0];
  assert.equal(command, f.ffmpeg);
  assert.deepEqual(args, ['-v', 'error', '-nostdin', '-i', f.audio, '-f', 'f32le', '-ac', '1', '-ar', '16000', 'pipe:1']);
  assert.deepEqual([spawnOptions.shell, spawnOptions.maxBuffer, spawnOptions.timeout], [false, FFMPEG_MAX_OUTPUT_BYTES, FFMPEG_TIMEOUT_MS]);
  assert.deepEqual(f.events.slice(1, 3).map(e => e.slice(1, 4)), [
    [path.join(f.models, REFERENCE_MODELS.whisper.file), REFERENCE_MODELS.whisper.size, REFERENCE_MODELS.whisper.sha256],
    [path.join(f.models, REFERENCE_MODELS.silero.file), REFERENCE_MODELS.silero.size, REFERENCE_MODELS.silero.sha256]]);
  assert.equal(f.events[3][1], f.runtime);
  assert.deepEqual(f.events[4].slice(2), [{ backend: 'cpu' }]);
  assert.deepEqual(f.events[6][1], { language: 'it', task: 'transcribe' });
  assert.deepEqual(f.disposed, ['session', 'vad', 'asr']);
});

test('language option reaches ASR validation and transcription', async t => {
  const { runSmoke } = await smoke();
  const ok = fixture(t, { language: 'en', text: 'hi' });
  await runSmoke(ok.options, ok.deps);
  assert.equal(ok.events.find(e => e[0] === 'asr')[1].language, 'en');
  const unsupported = fixture(t, { language: 'en' });
  await assert.rejects(runSmoke({ ...unsupported.options, language: 'it' }, unsupported.deps));
  assert.deepEqual(unsupported.disposed, ['vad', 'asr']);
});

test('reference constants stay identical to the runtime reference backend', async () => {
  const { REFERENCE_MODELS, REFERENCE_PACKAGE } = await smoke();
  const source = fs.readFileSync(path.join(__dirname, '../spike/stt-reference.mjs'), 'utf8');
  for (const m of Object.values(REFERENCE_MODELS)) for (const needle of [m.file, String(m.size), m.sha256]) assert.ok(source.includes(needle), needle);
  assert.ok(source.includes(`node_modules/${REFERENCE_PACKAGE}`));
  assert.ok(source.includes('node_modules/transcribe-cpp/dist/index.js'));
});

test('exact transcript mismatch fails (case, punctuation, whitespace) and still cleans up', async t => {
  const { runSmoke } = await smoke();
  for (const observed of ['Hello world', 'hello world.', 'hello world ', 'other']) {
    const f = fixture(t, { text: observed });
    await assert.rejects(runSmoke({ ...f.options, expect: 'hello world' }, f.deps), /transcript mismatch/);
    assert.deepEqual(f.disposed, ['session', 'vad', 'asr'], observed);
  }
});

test('main maps a mismatch to exit 1 and a pass to exit 0', async t => {
  const { main } = await smoke();
  const errors = [];
  const bad = fixture(t, { text: 'something else' });
  assert.equal(await main(['--audio', bad.audio, '--expect', 'hello world', '--ffmpeg', bad.ffmpeg], { ...bad.deps, err: t => errors.push(t) }), 1);
  assert.match(errors.join(''), /transcript mismatch/);
  const pass = fixture(t);
  assert.equal(await main(['--audio', pass.audio, '--expect', 'hello world', '--ffmpeg', pass.ffmpeg], pass.deps), 0);
});

test('no VAD speech fails and disposes; second model load failure disposes the first', async t => {
  const { runSmoke } = await smoke();
  const silent = fixture(t, { speech: false });
  await assert.rejects(runSmoke(silent.options, silent.deps), /VAD speech/);
  assert.deepEqual(silent.disposed, ['session', 'vad', 'asr']);
  const broken = fixture(t);
  const load = broken.transcribe.TranscribeModel.load;
  broken.transcribe.TranscribeModel.load = async (file, o) => { if (/silero/.test(file)) throw new Error('vad load failed'); return load(file, o); };
  await assert.rejects(runSmoke(broken.options, broken.deps), /vad load failed/);
  assert.deepEqual(broken.disposed, ['asr']);
});

test('conversion failures are bounded and stop before models or native code', async t => {
  const { runSmoke } = await smoke();
  const failures = [
    { status: 1, stdout: Buffer.alloc(0), stderr: Buffer.from('bad input') },
    { status: null, error: Object.assign(new Error('spawnSync ETIMEDOUT'), { code: 'ETIMEDOUT' }), stdout: null },
    { status: null, error: Object.assign(new Error('spawnSync ENOBUFS'), { code: 'ENOBUFS' }), stdout: null },
    { status: null, signal: 'SIGTERM', stdout: Buffer.alloc(8) },
    { status: 0, stdout: Buffer.alloc(6) }, { status: 0, stdout: Buffer.alloc(0) },
    { status: 0, stdout: Buffer.from(new Float32Array([NaN]).buffer) },
  ];
  for (const result of failures) {
    const f = fixture(t);
    f.deps.spawn = () => result;
    await assert.rejects(runSmoke(f.options, f.deps), /ffmpeg failed|non-finite/);
    assert.deepEqual(f.events, []);
  }
});

test('missing audio/ffmpeg, bad env and wrong native library fail before the next effect', async t => {
  const { runSmoke } = await smoke();
  const noAudio = fixture(t); fs.rmSync(noAudio.audio);
  await assert.rejects(runSmoke(noAudio.options, noAudio.deps), /audio is not accessible/);
  const dirAsFfmpeg = fixture(t);
  await assert.rejects(runSmoke({ ...dirAsFfmpeg.options, ffmpeg: dirAsFfmpeg.dir }, dirAsFfmpeg.deps), /ffmpeg is not a file/);
  const relative = fixture(t); relative.deps.env.PI_VOICE_STT_MODELS = 'models';
  await assert.rejects(runSmoke(relative.options, relative.deps), /PI_VOICE_STT_MODELS must be an absolute path/);
  const hash = fixture(t); hash.deps.verify = async () => { throw new Error('hash mismatch'); };
  await assert.rejects(runSmoke(hash.options, hash.deps), /hash mismatch/);
  assert.deepEqual(hash.events.map(e => e[0]), ['spawn']);
  const wrong = fixture(t); wrong.transcribe.artifactDir = () => wrong.dir;
  await assert.rejects(runSmoke(wrong.options, wrong.deps), /unexpected library/);
  assert.deepEqual(wrong.events.map(e => e[0]), ['spawn', 'verify', 'verify', 'import']);
  for (const f of [noAudio, dirAsFfmpeg, relative]) assert.deepEqual(f.events, []);
});

test('verifyFile enforces size then SHA-256 using small local files only', async t => {
  const { verifyFile } = await smoke();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stt-smoke-hash-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'x.bin'); fs.writeFileSync(file, 'abc');
  const sha = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
  const logs = [];
  await verifyFile(file, 3, sha, (...a) => logs.push(a));
  assert.match(logs[0][1], /"match":true/);
  await assert.rejects(verifyFile(file, 4, sha, () => {}), /size mismatch/);
  await assert.rejects(verifyFile(file, 3, '0'.repeat(64), () => {}), /hash mismatch/);
});
