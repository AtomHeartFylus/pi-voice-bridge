const test = require('node:test');
const assert = require('node:assert/strict');
const { doctor } = require('../scripts/doctor.js');

function fixture(missing) {
  const checked = [], messages = [], resolved = [];
  const config = { runtime: '/runtime', python: '/python', controlHost: '/host', models: '/models', kokoro: '/kokoro', sttAdapter: '/custom/stt.js', ttsCommand: '/custom/tts.exe' };
  return { config, checked, messages, resolved,
    filesystem: { statSync(file) { checked.push(file); if (file === missing || ![config.sttAdapter, config.ttsCommand].includes(file)) throw Error('missing'); return { isFile: () => true }; }, createReadStream() { throw Error('unexpected model read'); } },
    hashing: { createHash() { throw Error('unexpected hash'); } },
    requireRuntime: () => ({ resolve(name) { resolved.push(name); } }),
    output: { log: s => messages.push(s), error: s => messages.push(s) }
  };
}
test('custom backends require only their files and capture modules, without claiming inference', async () => {
  const f = fixture();
  assert.equal(await doctor(['--no-audio'], f), 0);
  assert.deepEqual(f.checked, [f.config.sttAdapter, f.config.ttsCommand]);
  assert.deepEqual(f.resolved, ['@handy-computer/recorder', 'koffi']);
  assert.ok(f.messages.some(s => /NOT CHECKED.*inference.*contract.*audio/i.test(s)));
});
test('missing custom backend files fail', async () => {
  for (const file of ['/custom/stt.js', '/custom/tts.exe']) {
    const f = fixture(file);
    assert.equal(await doctor(['--no-audio'], f), 1);
    assert.ok(f.messages.some(s => s.startsWith(`MISSING/INVALID ${file}`)));
  }
});
