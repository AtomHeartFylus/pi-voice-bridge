const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const doctor = path.join(root, 'scripts/doctor.js');
function scenario(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-c3-'));
  try {
    const runtime = path.join(dir, 'runtime');
    const env = { ...process.env };
    for (const key of Object.keys(env)) if (key.startsWith('PI_VOICE_')) delete env[key];
    env.PI_VOICE_STT_RUNTIME = runtime;
    env.PI_VOICE_STT_MODELS = path.join(dir, 'models');
    env.PI_VOICE_KOKORO_DIR = path.join(dir, 'kokoro');
    env.PI_VOICE_PYTHON = path.join(dir, 'missing-python');
    env.PI_VOICE_CONTROL_HOST = path.join(dir, 'missing-control-host');
    env.PI_VOICE_TTS_COMMAND = path.join(dir, 'missing-tts');
    const result = run(dir, env);
    return result;
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
function cli(args, env) {
  return spawnSync(process.execPath, [doctor, '--no-audio', ...args], { cwd: root, env, encoding: 'utf8' });
}
function output(r) { return `${r.stdout || ''}\n${r.stderr || ''}`; }
function assertSuccess(r) { assert.equal(r.error, undefined, r.error?.message); assert.equal(r.status, 0, output(r)); }
function assertFailure(r) { assert.equal(r.error, undefined, r.error?.message); assert.notEqual(r.status, 0, output(r)); }

test('TTS-only checks selected static executable, not STT dependencies or models', () => scenario((d, env) => {
  const exe = path.join(d, 'static-tts-fixture.js'); fs.writeFileSync(exe, "throw new Error('FIXTURE_EXECUTED');\n"); env.PI_VOICE_TTS_COMMAND = exe;
  const r = cli(['--stt', 'off', '--tts', 'on'], env); assertSuccess(r);
  assert.match(output(r), /NOT REQUIRED STT/i); assert.match(output(r), /NOT CHECKED custom backend inference, contract, or audio/i);
  assert.doesNotMatch(output(r), /FIXTURE_EXECUTED|IMPORT_SENTINEL/);
}));

test('STT-only accepts custom adapter without importing it or requiring TTS assets', () => scenario((d, env) => {
  for (const name of ['@handy-computer/recorder', 'koffi']) {
    const directory = path.join(env.PI_VOICE_STT_RUNTIME, 'node_modules', name);
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, 'index.js'), "throw new Error('IMPORT_SENTINEL');\n");
  }
  const adapter = path.join(d, 'adapter.js'); fs.writeFileSync(adapter, "throw new Error('ADAPTER_EXECUTED');\n"); env.PI_VOICE_STT_ADAPTER = adapter;
  const r = cli(['--stt', 'on', '--tts', 'off'], env); assertSuccess(r);
  assert.match(output(r), /NOT REQUIRED TTS/i); assert.match(output(r), /NOT CHECKED custom backend inference, contract, or audio/i);
  assert.doesNotMatch(output(r), /ADAPTER_EXECUTED|IMPORT_SENTINEL/);
}));

test('both directions off needs no assets', () => scenario((d, env) => { assertSuccess(cli(['--stt', 'off', '--tts', 'off'], env)); }));
test('default on/on fails without recorder dependencies', () => scenario((d, env) => { const r = cli([], env); assertFailure(r); assert.match(output(r), /MISSING\/INVALID @handy-computer\/recorder/); }));
test('selected missing TTS executable fails', () => scenario((d, env) => { const r = cli(['--stt', 'off', '--tts', 'on'], env); assertFailure(r); assert.match(output(r), /MISSING\/INVALID.*missing-tts/); }));
test('one selector preserves the other direction default', () => scenario((d, env) => {
  const sttOff = cli(['--stt', 'off'], env); assertFailure(sttOff); assert.match(output(sttOff), /MISSING\/INVALID.*missing-tts/);
  const ttsOff = cli(['--tts', 'off'], env); assertFailure(ttsOff); assert.match(output(ttsOff), /MISSING\/INVALID @handy-computer\/recorder/);
}));
test('invalid dormant options and paths still fail without exposing their values', () => scenario((d, base) => {
  for (const patch of [{ PI_VOICE_TTS_OPTIONS: '{"token":"SECRET_SENTINEL"' }, { PI_VOICE_STT_OPTIONS: '[]' }, { PI_VOICE_PYTHON: 'relative' }, { PI_VOICE_STT_ADAPTER: 'relative' }]) {
    const r = cli(['--stt', 'off', '--tts', 'off'], { ...base, ...patch }); assertFailure(r); assert.doesNotMatch(output(r), /SECRET_SENTINEL|token/);
  }
}));
test('optional missing control host fails only when required', () => scenario((d, env) => {
  assertSuccess(cli(['--stt', 'off', '--tts', 'off'], env)); assertFailure(cli(['--stt', 'off', '--tts', 'off', '--require-control-host'], env));
}));
test('selectors reject duplicate, unknown and malformed values with usage failure', () => scenario((d, env) => {
  for (const args of [['--stt','on','--stt','off'], ['--tts','on','--tts','off'], ['--wat'], ['--stt','maybe'], ['--tts'], ['--stt','off','sentinel-secret']]) {
    const r = cli(args, env); assertFailure(r); assert.doesNotMatch(output(r), /sentinel-secret|IMPORT_SENTINEL/);
  }
}));
test('dormant TTS args require valid schema even while off', () => scenario((d, env) => {
  delete env.PI_VOICE_TTS_COMMAND;
  env.PI_VOICE_TTS_ARGS = '["--safe"]'; assertSuccess(cli(['--stt','off','--tts','off'], env));
  assertFailure(cli(['--stt','off','--tts','on'], env));
  for (const invalid of ['{ "token": "SECRET_SENTINEL" }', '["--bad\\u0000arg"]', '{"token":"SECRET_SENTINEL"']) {
    env.PI_VOICE_TTS_ARGS = invalid; const r = cli(['--stt','off','--tts','off'], env); assertFailure(r); assert.doesNotMatch(output(r), /SECRET_SENTINEL|token/);
  }
}));
