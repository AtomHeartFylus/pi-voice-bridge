const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');

test('reference model growth after stat is bounded and rejected', async t => {
  const { checkVoiceConfiguration, REFERENCE_MODEL_PINS } = await import('../spike/voice-diagnostics.mjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-growth-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const models = path.join(root, 'models'); fs.mkdirSync(models);
  const [whisper, silero] = REFERENCE_MODEL_PINS.stt;
  const whisperPath = path.join(models, whisper[0]);
  const sileroPath = path.join(models, silero[0]);
  fs.writeFileSync(sileroPath, Buffer.alloc(silero[1], 1));
  let bytesRead = 0, stream, closed, hashIndex = 0;
  const realFs = fs;
  const result = await checkVoiceConfiguration({
    runtime: path.join(root, 'runtime'), models, kokoro: root, python: path.join(root, 'python.exe'), controlHost: path.join(root, 'host.exe'),
  }, { ttsEnabled: false }, {
    runtimeRequire: () => ({ resolve() {} }),
    fs: {
      statSync(file) {
        if (file === whisperPath) return { isFile: () => true, size: whisper[1] };
        if (file !== sileroPath) return { isFile: () => true };
        return realFs.statSync(file);
      },
      createReadStream(file, options) {
        if (file === whisperPath) return Readable.from([Buffer.from('skipped pinned large model')]);
        // Called after the checker has statted the fixture; grow it before streaming.
        realFs.appendFileSync(file, Buffer.from('post-stat-growth'));
        stream = realFs.createReadStream(file, options);
        closed = new Promise(resolve => stream.once('close', resolve));
        stream.on('data', chunk => { bytesRead += chunk.length; });
        return stream;
      },
    },
    // Only the read bound is under test here; expected digests are injected so
    // growth cannot be rejected merely by a different unrelated fixture hash.
    hashing: { createHash() { const expected = [whisper[2], silero[2]][hashIndex++]; return { update() {}, digest() { return expected; } }; } },
  });
  assert.ok(bytesRead <= silero[1] + 1, `read ${bytesRead}, limit ${silero[1] + 1}`);
  assert.deepEqual(result.checks.filter(c => c.status === 'missing/invalid').map(c => c.code), ['stt.model.1']);
  await closed;
  assert.ok(stream.bytesRead <= silero[1] + 1, 'Kernel reads must also stay within the one-extra-byte growth probe');
  assert.equal(stream.closed, true);
});
