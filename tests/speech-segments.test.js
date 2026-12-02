const { test } = require('node:test');
const assert = require('node:assert/strict');
const modulePromise = import('../spike/speech-segments.mjs');

async function check(text, options) {
  const { planOrdinarySpeech } = await modulePromise;
  const result = planOrdinarySpeech(text, { options });
  assert.equal(result.pieces.join(''), text);
  assert.ok(result.pieces.every(p => p.length > 0 && p.length <= 512 && p.isWellFormed()));
  assert.deepEqual(result.segments, result.pieces.filter(p => p.trim()));
  assert.deepEqual(result.batches.flat(), result.segments);
  assert.ok(result.batches.every(b => b.length > 0 && b.length <= 16 && b.every(s => s.trim()) && Buffer.byteLength(JSON.stringify(options === undefined ? {segments:b} : {segments:b, options})) <= 32768));
  return result;
}

test('fixed text and segment boundaries', async () => {
  const { ORDINARY_SPEECH_LIMIT, planOrdinarySpeech } = await modulePromise;
  assert.equal(ORDINARY_SPEECH_LIMIT, 65536);
  for (const n of [4096,4097,8192,8704,65536]) {
    const r = await check('A'.repeat(n));
    assert.equal(r.segments.length, Math.ceil(n / 512));
    assert.equal(r.batches.length, Math.ceil(r.segments.length / 16));
  }
  assert.throws(() => planOrdinarySpeech('A'.repeat(65537)));
});

test('unicode clusters and oversized fallback', async () => {
  for (const cluster of ['😀', 'e\u0301', '👩‍👩‍👧‍👦']) {
    const r = await check(cluster.repeat(400));
    assert.ok(r.pieces.every(p => p === cluster.repeat(p.length / cluster.length)));
  }
  const huge = 'a' + '\u0301'.repeat(700);
  const r = await check(huge);
  assert.deepEqual(r.pieces.map(p => p.length), [512,189]);
});

test('formatting regions, escaping, code and URLs preserve source', async () => {
  for (const text of ['word' + ' '.repeat(1200) + 'tail', '\r\n\tX\t\r\n', 'const x = "a\\b"; https://example.org/x?q=hi\n'.repeat(300), '\\"'.repeat(32768)]) await check(text);
  const r = await check('x' + ' '.repeat(1200) + 'y');
  assert.ok(r.pieces.some(p => !p.trim()));
});

test('options validation, payload and immutability', async () => {
  const { planOrdinarySpeech } = await modulePromise;
  const options = Object.freeze({ value: 'x'.repeat(4084) });
  assert.equal(Buffer.byteLength(JSON.stringify(options)), 4096);
  const text = '😀'.repeat(30000);
  const r = await check(text, options);
  assert.equal(options.value.length, 4084);
  assert.equal(text.length, 60000);
  assert.ok(r.batches.length > 1);
  assert.throws(() => planOrdinarySpeech('x', {options:{value:'x'.repeat(4085)}}));
  assert.throws(() => planOrdinarySpeech('x', {options:{bad:Infinity}}));
  let invoked = 0;
  const bad = {}; Object.defineProperty(bad, 'secret', {enumerable:true, get(){ invoked++; throw Error('getter'); }});
  assert.throws(() => planOrdinarySpeech('x', {options:bad}));
  assert.equal(invoked, 0);
});

test('entire source rejected before planning', async () => {
  const { planOrdinarySpeech } = await modulePromise;
  for (const text of ['', ' \r\n\t', 'valid'.repeat(1000)+'\ud800', 'valid'.repeat(1000)+'\x00', 'valid\x85', 7]) assert.throws(() => planOrdinarySpeech(text));
});
