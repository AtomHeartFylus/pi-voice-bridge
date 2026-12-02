const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { doctor } = require('../scripts/doctor.js');

const pins = {
  'whisper-medium-Q8_0.gguf': [831538144, '09e6a65e7de377aa5b10bae24608bc6f8ca2ed04b3993ef10d4a02bcd9a82adf'],
  'silero-vad-v6.2-F32.gguf': [1241056, '0d871a800c420fdd5d1b17a3aea4296d1c39608f0ff4a9295eb76457eb1c88e6'],
  'kokoro-v1.0.onnx': [325505369, 'beb0d1848dee9a49da392cc3df26958d46cfa35d321edf434f52949153f0df3a'],
  'voices-v1.0.bin': [28214398, 'bca610b8308e8d99f32e6fe4197e7ec01679264efed0cac9140fe9c29f1fbf7d']
};
function fixture({ badFile, badHash, missingModule } = {}) {
  const messages = [];
  const checked = [];
  const config = { runtime: '/runtime', python: '/python', controlHost: '/missing-host', models: '/models', kokoro: '/kokoro' };
  const filesystem = {
    statSync(file) {
      checked.push(file);
      if (file === config.controlHost || path.basename(file) === badFile) throw Error('missing');
      return { isFile: () => true, size: pins[path.basename(file)]?.[0] };
    },
    async *createReadStream(file) { yield path.basename(file); }
  };
  const hashing = { createHash(algorithm) {
    assert.equal(algorithm, 'sha256');
    let name;
    return { update(chunk) { name = chunk; }, digest(encoding) {
      assert.equal(encoding, 'hex');
      return name === badHash ? 'wrong' : pins[name][1];
    } };
  } };
  return { config, filesystem, hashing, checked, messages,
    requireRuntime: () => ({ resolve(name) { if (name === missingModule) throw Error('missing'); } }),
    output: { log: s => messages.push(s), error: s => messages.push(s) } };
}

test('optional control host is not checked by default', async () => {
  const f = fixture();
  assert.equal(await doctor(['--no-audio'], f), 0);
  assert.ok(!f.checked.includes(f.config.controlHost));
  assert.ok(f.messages.some(s => s.startsWith('NOT CHECKED /missing-host')));
  assert.equal(f.messages.filter(s => s.includes('sha256 matched')).length, 4);
  assert.ok(!f.messages.some(s => s.startsWith('OK /missing-host')));
});

test('required control host missing fails', async () => {
  const f = fixture();
  assert.equal(await doctor(['--no-audio', '--require-control-host'], f), 1);
  assert.ok(f.messages.some(s => s.startsWith('MISSING/INVALID /missing-host')));
});

test('mandatory dependencies and every model hash remain required', async () => {
  for (const name of Object.keys(pins)) {
    const f = fixture({ badHash: name });
    assert.equal(await doctor(['--no-audio'], f), 1, name);
    assert.ok(f.messages.some(s => s.includes(name) && s.includes('sha256 mismatch')));
    const missing = fixture({ badFile: name });
    assert.equal(await doctor(['--no-audio'], missing), 1, name);
  }
  for (const name of ['@handy-computer/recorder', 'koffi']) {
    assert.equal(await doctor(['--no-audio'], fixture({ missingModule: name })), 1);
  }
  for (const name of ['python', 'index.js', 'transcribe.dll']) {
    assert.equal(await doctor(['--no-audio'], fixture({ badFile: name })), 1);
  }
});

test('invalid arguments rejected', async () => {
  for (const args of [[], ['--require-control-host'], ['--no-audio', '--bad'], ['--no-audio', '--no-audio']]) {
    await assert.rejects(doctor(args, fixture()), /Use:/);
  }
});
