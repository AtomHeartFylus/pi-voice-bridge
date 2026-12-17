import test from 'node:test';
import assert from 'node:assert/strict';
import { createFinalReader } from '../spike/final-reader.mjs';
import { isSpeakableSegment } from '../spike/response-speech.mjs';

const tick = () => new Promise(resolve => setImmediate(resolve));
// The fake enforces the REAL predicate: it throws exactly when startSpeechSegments would reject a segment.
function strictSpeech({ failWith } = {}) {
  const calls = [];
  return { calls, busy: () => false, whenIdle: () => Promise.resolve(),
    startSegments(segments, callbacks) {
      if (failWith) throw new Error(failWith);
      if (!segments.every(isSpeakableSegment)) throw new Error('Invalid speech segments.');
      let resolve; const closed = new Promise(r => { resolve = r; });
      const call = { segments, callbacks, resolve };
      calls.push(call);
      return { closed, stop: async () => true };
    } };
}
const finish = call => { for (let i = 1; i <= call.segments.length; i++) call.callbacks.onProgress(i); call.resolve({ ok: true, reason: 'done', completedSegments: call.segments.length }); };
const bad = [['ESC', 'color \x1b[31mred'], ['C1 CSI', 'before \x9b after'], ['DEL', 'del\x7fchar'], ['lone surrogate', 'lone \ud800 surrogate']];

for (const [name, text] of bad) {
  test(`an unspeakable final (${name}) is skipped whole and the next final plays without an error hold`, async () => {
    const speech = strictSpeech(), skips = [], errors = [];
    const r = createFinalReader({ speech, onSkip: e => skips.push(e), onError: e => errors.push(e) });
    assert.equal(r.enqueue(text, { id: 'A' }), false);
    assert.equal(r.enqueue('A valid final.', { id: 'B' }), true);
    assert.equal(speech.calls.length, 1, 'B must start');
    assert.deepEqual(speech.calls[0].segments, ['A valid final.']);
    assert.deepEqual(r.snapshot().holds, []);
    assert.deepEqual(errors, []);
    assert.equal(skips.length, 1);
    assert.deepEqual(skips[0], { reason: 'unspeakable', units: text.length });
    assert.equal(JSON.stringify(skips[0]).includes('valid'), false);
    assert.equal(r.snapshot().counters.skipped, 1);
    r.resume('user'); assert.equal(speech.calls.length, 1, 'resume must not replay or restart anything');
    finish(speech.calls[0]); await tick();
    assert.equal(r.snapshot().queue.length, 0);
  });
}

test('a bad segment later in a long final skips the whole final, not just a prefix', () => {
  const speech = strictSpeech(), skips = [];
  const r = createFinalReader({ speech, onSkip: e => skips.push(e) });
  const text = 'Clean sentence one. '.repeat(40) + 'tail \x1b[0m end';
  assert.equal(r.enqueue(text, { id: 1 }), false);
  assert.equal(speech.calls.length, 0);
  assert.equal(r.snapshot().queue.length, 0);
  assert.equal(skips.length, 1); assert.equal(skips[0].units, text.length);
});

test('tab, LF and CRLF are speakable and read normally', async () => {
  const speech = strictSpeech(), skips = [];
  const r = createFinalReader({ speech, onSkip: e => skips.push(e) });
  const text = 'Column\tone.\r\nSecond line.\nThird.\r\n';
  assert.equal(r.enqueue(text, { id: 1 }), true);
  assert.equal(skips.length, 0); assert.equal(r.snapshot().counters.skipped, 0);
  assert.equal(speech.calls.length, 1);
  // Only a trailing formatting-only segment is not sent; every spoken byte, including TAB and CRLF, is verbatim.
  assert.equal(speech.calls[0].segments.join(''), text.replace(/\n$/, ''), 'text is preserved exactly');
  assert.deepEqual(r.snapshot().holds, []);
});

test('a startSegments failure for another reason still adds the error hold', () => {
  const speech = strictSpeech({ failWith: 'Speech channel is busy.' }), skips = [], errors = [];
  const r = createFinalReader({ speech, onSkip: e => skips.push(e), onError: e => errors.push(e) });
  assert.equal(r.enqueue('perfectly fine text', { id: 1 }), true);
  assert.deepEqual(r.snapshot().holds, ['error']);
  assert.equal(errors.length, 1); assert.equal(skips.length, 0); assert.equal(r.snapshot().counters.skipped, 0);
  assert.equal(r.snapshot().queue.length, 1, 'the final stays queued');
});

test('a skipped final does not evict waiting items when the queue is full', () => {
  const speech = strictSpeech(), skips = [], limits = [];
  const r = createFinalReader({ speech, limits: { maxMessages: 2 }, onSkip: e => skips.push(e), onLimit: e => limits.push(e) });
  assert.equal(r.enqueue('active', { id: 'active' }), true);
  assert.equal(r.enqueue('waiting', { id: 'waiting' }), true);
  const before = r.snapshot();
  assert.equal(before.queue.length, 2);
  assert.equal(r.enqueue('evict?\x1b[1m', { id: 'bad' }), false);
  const after = r.snapshot();
  assert.deepEqual(after.queue.map(x => x.id), ['active', 'waiting']);
  assert.deepEqual(limits, []); assert.equal(after.counters.evicted, 0); assert.equal(after.counters.rejected, 0);
  assert.equal(after.counters.skipped, 1); assert.equal(skips.length, 1);
});

test('re-delivering a skipped id is silently ignored (no second onSkip)', () => {
  const speech = strictSpeech(), skips = [];
  const r = createFinalReader({ speech, onSkip: e => skips.push(e) });
  assert.equal(r.enqueue('bad\x1b', { id: 'X' }), false);
  assert.equal(r.enqueue('bad\x1b', { id: 'X' }), false);
  assert.equal(skips.length, 1); assert.equal(r.snapshot().counters.skipped, 1);
});

test('a final without an id is skipped too, and a throwing onSkip cannot break the reader', () => {
  const speech = strictSpeech();
  const r = createFinalReader({ speech, onSkip: () => { throw new Error('observer'); } });
  assert.equal(r.enqueue('no id\x9b'), false);
  assert.equal(r.enqueue('fine'), true);
  assert.equal(speech.calls.length, 1); assert.deepEqual(r.snapshot().holds, []);
});

test('the shared predicate keeps its contract', () => {
  for (const ok of ['x', 'a\tb', 'a\r\nb', 'a'.repeat(512)]) assert.equal(isSpeakableSegment(ok), true, JSON.stringify(ok));
  for (const no of ['', '  \n', 'a'.repeat(513), 'a\x00', 'a\x08', 'a\x0b', 'a\x0c', 'a\x1b', 'a\x7f', 'a\x80', 'a\x9f', '\ud800', '\udc00x', 5, null]) assert.equal(isSpeakableSegment(no), false, JSON.stringify(no));
});

test('the decision depends only on the whole text: a control-only segment skips the whole final', () => {
  for (const text of ['A. \x0b', 'A. \x0c', 'A\x0bB']) {
    const speech = strictSpeech(), skips = [];
    const r = createFinalReader({ speech, onSkip: e => skips.push(e) });
    assert.equal(r.enqueue(text, { id: 'A' }), false);
    assert.equal(speech.calls.length, 0); assert.equal(r.snapshot().usage.messages, 0);
    assert.deepEqual(skips, [{ reason: 'unspeakable', units: text.length }]);
  }
});
test('tab and CRLF formatting is read normally by the reader', () => {
  const speech = strictSpeech(), skips = [];
  const r = createFinalReader({ speech, onSkip: e => skips.push(e) });
  assert.equal(r.enqueue('One\tcolumn.\r\n\r\nNext.', { id: 'A' }), true);
  assert.equal(skips.length, 0); assert.equal(speech.calls[0].segments.join(''), 'One\tcolumn.\r\n\r\nNext.');
});
