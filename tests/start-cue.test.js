const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const load = () => import('../spike/start-cue.mjs');
function fake() {
  const calls = []; let callback;
  function playSound() { assert.fail('synchronous PlaySoundW forbidden'); }
  playSound.async = (sound, module, flags, cb) => { calls.push([sound, module, flags]); callback = cb; };
  const lib = { func: signature => { calls.push(signature); return playSound; }, unload: () => assert.fail('library unloaded') };
  return { calls, koffi: { load: filename => { calls.push(filename); return lib; } }, complete: (err, result) => callback(err, result) };
}
test('prepares trusted native binding without playing and invokes only async fixed cue', async () => {
  const { prepareStartCue } = await load(); const f = fake();
  const play = await prepareStartCue({ platform: 'win32', env: { SystemRoot: 'C:\\Windows' }, koffi: f.koffi });
  assert.deepEqual(f.calls, ['C:\\Windows\\System32\\winmm.dll', 'int __stdcall PlaySoundW(const void *sound, void *module, uint32_t flags)']);
  const pending = play();
  const [wave, module, flags] = f.calls.at(-1);
  assert.equal(module, null); assert.equal(flags, 0x16);
  assert.equal(wave.length, 28844);
  assert.equal(wave.toString('ascii', 0, 4), 'RIFF'); assert.equal(wave.readUInt32LE(4), 28836);
  assert.equal(wave.toString('ascii', 8, 16), 'WAVEfmt '); assert.equal(wave.readUInt32LE(16), 16);
  assert.equal(wave.readUInt16LE(20), 1); assert.equal(wave.readUInt16LE(22), 1);
  assert.equal(wave.readUInt32LE(24), 48000); assert.equal(wave.readUInt32LE(28), 96000);
  assert.equal(wave.readUInt16LE(32), 2); assert.equal(wave.readUInt16LE(34), 16);
  assert.equal(wave.toString('ascii', 36, 40), 'data'); assert.equal(wave.readUInt32LE(40), 28800);
  assert.equal(wave.readInt16LE(44), 0); assert.equal(wave.readInt16LE(wave.length - 2), 0);
  assert.equal(createHash('sha256').update(wave).digest('hex'), 'e818467855748d9b5eb20b3924cee337026702e801adbe30b81a8f83c62c2748');
  f.complete(null, 1); await pending;
});
for (const result of [0, undefined, null, true, 1.5, NaN, 2147483648]) test(`rejects invalid native result ${String(result)}`, async () => {
  const { prepareStartCue } = await load(); const f = fake();
  const play = await prepareStartCue({ platform: 'win32', env: { WINDIR: 'C:\\Windows' }, koffi: f.koffi });
  const p = play(); f.complete(null, result); await assert.rejects(p);
});
test('rejects callback error', async () => {
  const { prepareStartCue } = await load(); const f = fake();
  const play = await prepareStartCue({ platform: 'win32', env: { SystemRoot: 'C:\\Windows' }, koffi: f.koffi });
  const p = play(); f.complete(new Error('native error'), 1); await assert.rejects(p);
});
for (const [platform, root] of [['linux', 'C:\\Windows'], ['win32', undefined], ['win32', 'relative'], ['win32', '\\\\server\\share'], ['win32', 'C:\\Windows\\..\\evil']]) test(`rejects unsafe root/platform ${platform} ${root}`, async () => {
  const { prepareStartCue } = await load(); const f = fake();
  await assert.rejects(prepareStartCue({ platform, env: { SystemRoot: root }, koffi: f.koffi })); assert.deepEqual(f.calls, []);
});
