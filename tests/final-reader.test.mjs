import test from 'node:test';
import assert from 'node:assert/strict';
import { createFinalReader } from '../spike/final-reader.mjs';

const tick = () => new Promise(resolve => setImmediate(resolve));
function fake() {
  const calls = []; let busy = false, idle;
  return { calls, busy: () => busy, setBusy: v => { busy = v; if (!v && idle) { idle(); idle = null; } },
    whenIdle: () => new Promise(resolve => { idle = resolve; }),
    startSegments(segments, callbacks) {
      let resolve; const closed = new Promise(r => { resolve = r; });
      const call = { segments, callbacks, resolve, stopResult: true, stops: 0 };
      calls.push(call);
      return { closed, stop: async () => { call.stops++; return call.stopResult; } };
    } };
}
const finish = (call, n = call.segments.length, ok = true, reason = 'done') => {
  for (let i = 1; i <= n; i++) call.callbacks.onProgress(i);
  call.resolve({ ok, reason, completedSegments: n });
};

test('activity status follows the owned speech ticket and ignores late or stopping callbacks', async () => {
  const speech = fake(), statuses = [], r = createFinalReader({ speech, onStatus: state => statuses.push(state) });
  r.enqueue('first'); const first = speech.calls[0];
  assert.equal(statuses.at(-1).phase, 'synthesizing', 'queued text alone is not speaking');
  first.callbacks.onState('speaking');
  assert.equal(statuses.at(-1).phase, 'speaking');
  first.callbacks.onState('synthesizing');
  assert.equal(statuses.at(-1).phase, 'synthesizing', 'between segments is not speaking');
  const paused = r.pause('user');
  const before = statuses.length;
  first.callbacks.onState('speaking');
  assert.equal(statuses.length, before, 'a stop request must fence stale activity immediately');
  first.resolve({ ok: false, reason: 'cancelled', completedSegments: 0 }); await paused;
  assert.equal(statuses.at(-1).phase, undefined);
  r.resume('user'); assert.equal(speech.calls.length, 2);
  const after = statuses.length; first.callbacks.onState('speaking');
  assert.equal(statuses.length, after, 'old ticket cannot repaint a replacement');
  finish(speech.calls[1]); await tick(); assert.equal(statuses.at(-1).active, false);
});

test('concurrent pause reasons stop the same reader ticket once', async () => {
  const speech = fake(), r = createFinalReader({ speech });
  r.enqueue('hello');
  const first = r.pause('capture'), second = r.pause('user');
  speech.calls[0].resolve({ ok: false, reason: 'cancelled', completedSegments: 0 });
  assert.deepEqual(await Promise.all([first, second]), [true, true]);
  assert.equal(speech.calls[0].stops, 1);
});

test('busy FIFO, identity dedupe and identical text', async () => {
  const speech = fake(); speech.setBusy(true);
  const r = createFinalReader({ speech });
  r.enqueue('same', { id: 1 }); r.enqueue('same', { id: 2 }); assert.equal(r.enqueue('ignored', { id: 1 }), false);
  r.wake(); assert.equal(speech.calls.length, 0); speech.setBusy(false); await tick();
  assert.deepEqual(speech.calls[0].segments, ['same']); finish(speech.calls[0]); await tick();
  assert.deepEqual(speech.calls[1].segments, ['same']); finish(speech.calls[1]); await tick();
  assert.equal(r.snapshot().queue.length, 0);
});

test('interrupt replay, independent holds and delayed failed stop', async () => {
  const speech = fake(), r = createFinalReader({ speech });
  const text = 'a'.repeat(240) + 'b'.repeat(240) + 'c'; r.enqueue(text); r.enqueue('later');
  const call = speech.calls[0]; call.callbacks.onProgress(1); call.stopResult = false;
  assert.equal(await r.pause(), false); await r.pause('capture');
  r.resume('capture'); r.resume('user'); assert.equal(speech.calls.length, 1);
  await r.pause('user'); call.resolve({ ok: false, reason: 'stopped', completedSegments: 1 }); await tick();
  assert.equal(speech.calls.length, 1); r.resume('user');
  assert.equal(speech.calls[1].segments.join(''), text.slice(240)); finish(speech.calls[1]); await tick();
  assert.equal(speech.calls[2].segments.join(''), 'later');
});

test('errors and invalid acknowledgements retain work without retry', async () => {
  const speech = fake(), r = createFinalReader({ speech }); r.enqueue('hello');
  speech.calls[0].resolve({ ok: false, reason: 'broken', completedSegments: 0 }); await tick();
  r.wake(); assert.equal(speech.calls.length, 1); assert.equal(r.snapshot().queue[0].text, 'hello');
  r.resume('error'); speech.calls[1].callbacks.onProgress(2);
  speech.calls[1].resolve({ ok: true, completedSegments: 0 }); await tick();
  assert.ok(r.snapshot().holds.includes('error')); assert.equal(r.snapshot().queue[0].text, 'hello');
});

test('unicode partitions and batching preserve exact content', async () => {
  const speech = fake(), r = createFinalReader({ speech });
  const text = ('😀word '.repeat(1500)) + 'end'; r.enqueue(text); let joined = '';
  while (r.snapshot().queue.length) {
    const call = speech.calls.at(-1); assert.ok(call.segments.length <= 16);
    for (const s of call.segments) { assert.ok(Array.from(s).length <= 240); assert.ok(s.length <= 512); assert.doesNotMatch(s, /[\uD800-\uDBFF]$/u); }
    assert.ok(Buffer.byteLength(JSON.stringify(call.segments)) <= 32768);
    joined += call.segments.join(''); finish(call); await tick();
  }
  assert.equal(joined, text);
});

test('formatting-only regions do not stall speech or consume a word without acknowledgement', async () => {
  const speech = fake(), r = createFinalReader({ speech });
  const text = ' '.repeat(500) + 'Prima.\nSeconda.' + '\n'.repeat(500);
  assert.equal(r.enqueue(' \n\t '), false);
  r.enqueue(text); let spoken = '';
  while (r.snapshot().queue.length) {
    const call = speech.calls.at(-1);
    assert.ok(call.segments.every(s => s.trim().length));
    spoken += call.segments.join(''); finish(call); await tick();
  }
  assert.deepEqual(spoken.split(/\s+/u).filter(Boolean), text.split(/\s+/u).filter(Boolean));
  assert.deepEqual(r.snapshot().holds, []);
});

test('cancelled is intentional only during stop; progress cannot skip segments', async () => {
  const speech = fake(), r = createFinalReader({ speech });
  const text = 'a'.repeat(240) + 'b'.repeat(240) + 'c';
  r.enqueue(text); const first = speech.calls[0];
  first.callbacks.onProgress(1); first.callbacks.onProgress(1);
  const paused = r.pause(); first.resolve({ ok: false, reason: 'cancelled', completedSegments: 1 });
  assert.equal(await paused, true); await tick();
  assert.deepEqual(r.snapshot().holds, ['user']);
  assert.equal(r.snapshot().queue[0].text, text.slice(240));
  r.resume(); const second = speech.calls[1];
  second.callbacks.onProgress(2);
  second.resolve({ ok: false, reason: 'cancelled', completedSegments: 0 }); await tick();
  assert.ok(r.snapshot().holds.includes('error'));
  assert.equal(r.snapshot().queue[0].text, text.slice(240));
});

test('unexpected cancelled or failed stop remains an error', async () => {
  for (const reason of ['cancelled', 'error']) {
    const speech = fake(), r = createFinalReader({ speech }); r.enqueue('hello');
    if (reason === 'error') { speech.calls[0].stopResult = false; await r.pause(); }
    speech.calls[0].resolve({ ok: false, reason, completedSegments: 0 }); await tick();
    assert.ok(r.snapshot().holds.includes('error')); assert.equal(r.snapshot().queue[0].text, 'hello');
  }
});

test('canPlay and disposal retain pending work', async () => {
  const speech = fake(); let allowed = false;
  const r = createFinalReader({ speech, canPlay: () => allowed }); r.enqueue('pending'); r.wake();
  assert.equal(speech.calls.length, 0); allowed = true; r.wake();
  speech.calls[0].stopResult = false; assert.equal(await r.dispose(), false);
  assert.equal(r.snapshot().queue[0].text, 'pending');
});

test('a held foreign item is retained under a self-releasing hold only while nothing queued is eligible; resume cannot bypass the check', async () => {
  const speech = fake(); const current = new Set(), held = [];
  const r = createFinalReader({ speech, canPlayItem: item => current.has(item.entryId), onHold: item => held.push(item.id) });
  r.enqueue('away text', { id: 'a', session: 's', entryId: 'a' });
  assert.equal(speech.calls.length, 0, 'the only item is away');
  assert.deepEqual(r.snapshot().holds, ['anchor']); assert.deepEqual(held, ['a']);
  for (const reason of ['anchor', 'user', 'context', 'error']) r.resume(reason);
  r.wake(); assert.equal(speech.calls.length, 0, 'resume is not a bypass while still away');
  assert.deepEqual(r.snapshot().queue.map(x => x.text), ['away text']);
  current.add('a'); r.wake();
  assert.deepEqual(speech.calls.map(c => c.segments), [['away text']]); assert.deepEqual(r.snapshot().holds, []);
  finish(speech.calls[0]); await tick(); assert.equal(r.snapshot().queue.length, 0);
});
test('an anchor check that throws or is not strictly true holds the item; explicit holds still gate the check', async () => {
  const speech = fake(); let mode = 'throw'; let checks = 0;
  const r = createFinalReader({ speech, canPlayItem: () => { checks++; if (mode === 'throw') throw new Error('boom'); return mode === 'truthy' ? 'yes' : true; } });
  r.enqueue('x', { id: 'a', entryId: 'a' }); assert.equal(speech.calls.length, 0);
  assert.deepEqual(r.snapshot().holds, ['anchor']); assert.equal(r.snapshot().queue.length, 1, 'unverifiable anchors are retained, never spoken or dropped');
  mode = 'truthy'; r.wake(); assert.equal(speech.calls.length, 0, 'only a strict true admits playback');
  const held = createFinalReader({ speech, canPlayItem: () => { checks++; return false; } }); await held.pause('user'); const before = checks; held.enqueue('z', { id: 'c', entryId: 'c' });
  assert.equal(held.snapshot().queue.length, 1); assert.equal(checks, before, 'an explicit hold preserves queued work without evaluating it');
  mode = 'ok'; r.wake(); assert.deepEqual(speech.calls.map(c => c.segments), [['x']]);
});

// ---- Current-branch finals overtake foreign-held finals (user-approved) -------------------------------------------
const heldReader = (speech, extra = {}) => {
  const current = new Set(); const holds = [], limits = [];
  const r = createFinalReader({ speech, canPlayItem: item => current.has(item.entryId), onHold: item => holds.push(item.id), onLimit: e => limits.push(e), ...extra });
  return { r, current, holds, limits };
};
const item = (r, text, id) => r.enqueue(text, { id, session: 's', entryId: id });

test('an eligible later final overtakes a foreign-held earlier one; the held one is never spoken in the wrong context and resumes when its anchor returns', async () => {
  const speech = fake(), { r, current, holds } = heldReader(speech);
  item(r, 'A text', 'a'); assert.equal(speech.calls.length, 0);
  current.add('b1'); current.add('b2');
  item(r, 'B one', 'b1'); item(r, 'B two', 'b2');
  assert.deepEqual(speech.calls.map(c => c.segments), [['B one']], 'B is read although A is queued ahead of it');
  assert.deepEqual(r.snapshot().holds, [], 'a held foreign item is not a global hold while another item is eligible');
  finish(speech.calls[0]); await tick();
  assert.deepEqual(speech.calls.map(c => c.segments), [['B one'], ['B two']], 'FIFO among eligible items');
  finish(speech.calls[1]); await tick();
  assert.deepEqual(speech.calls.map(c => c.segments.join('')).filter(t => t.includes('A')), [], 'A never spoken in B');
  assert.deepEqual(r.snapshot().queue.map(x => [x.id, x.text]), [['a', 'A text']], 'A is retained, not dropped');
  assert.deepEqual(r.snapshot().holds, ['anchor']); assert.deepEqual(holds, ['a', 'a'], 'reported once per transition into the hold');
  current.delete('b1'); current.delete('b2'); current.add('a'); r.wake();
  assert.deepEqual(speech.calls.at(-1).segments, ['A text']); finish(speech.calls.at(-1)); await tick();
  assert.equal(r.snapshot().queue.length, 0); assert.deepEqual(r.snapshot().holds, []);
});

test('removing an active item that is not queue[0] removes it by identity and never drops the held item ahead of it', async () => {
  const speech = fake(), { r, current } = heldReader(speech);
  item(r, 'A text', 'a'); current.add('b'); item(r, 'B ' + 'x'.repeat(238) + ' ' + 'y'.repeat(10), 'b');
  const call = speech.calls[0]; assert.ok(call.segments.length >= 1);
  call.callbacks.onProgress(1);
  assert.equal(r.snapshot().queue[0].id, 'a'); assert.equal(r.snapshot().queue[0].completedSegments, 0);
  finish(call, call.segments.length, true); await tick();
  assert.deepEqual(r.snapshot().queue.map(x => x.id), ['a']);
  // an error close with a partially acknowledged non-head item also leaves the head untouched
  current.add('c'); item(r, 'C text', 'c'); speech.calls.at(-1).resolve({ ok: false, reason: 'broken', completedSegments: 0 }); await tick();
  assert.deepEqual(r.snapshot().queue.map(x => x.id), ['a', 'c']); assert.ok(r.snapshot().holds.includes('error'));
});

test('explicit user/capture/error holds remain authoritative over an eligible overtaking item', async () => {
  const speech = fake(), { r, current } = heldReader(speech);
  await r.pause('capture'); item(r, 'A', 'a'); current.add('b'); item(r, 'B', 'b');
  assert.equal(speech.calls.length, 0); r.resume('capture'); assert.deepEqual(speech.calls.map(c => c.segments), [['B']]);
});

test('the queue is capped by message count including foreign-held items; oldest waiting item is evicted with a text-free structured event', () => {
  const speech = fake(), { r, limits } = heldReader(speech, { limits: { maxMessages: 3 } });
  for (const id of ['a', 'b', 'c']) item(r, `secret transcript ${id}`, id);
  assert.equal(limits.length, 0); assert.equal(item(r, 'secret transcript d', 'd'), true);
  assert.deepEqual(r.snapshot().queue.map(x => x.id), ['b', 'c', 'd']);
  assert.equal(limits.length, 1); const e = limits[0];
  assert.deepEqual([e.action, e.reason, e.count, e.maxMessages], ['evicted', 'messages', 1, 3]);
  assert.equal(e.queuedMessages, 3); assert.ok(Number.isInteger(e.units) && e.units === 'secret transcript a'.length && Number.isInteger(e.queuedUnits));
  assert.doesNotMatch(JSON.stringify(e), /secret|transcript/);
  assert.deepEqual(r.snapshot().counters, { evicted: 1, rejected: 0, skipped: 0 });
  assert.deepEqual([r.snapshot().usage.messages, r.snapshot().limits.maxMessages, r.snapshot().limits.maxUnits, r.snapshot().limits.maxRecentIds], [3, 3, 262144, 512]);
});

test('the queue is capped by UTF-16 code units; several oldest waiting items are evicted until the new final fits', () => {
  const speech = fake(), { r, limits } = heldReader(speech, { limits: { maxUnits: 12 } });
  item(r, 'aaaa', 'a'); item(r, 'bbbb', 'b'); item(r, '😀😀', 'c'); // 4 + 4 + 4 units
  assert.equal(r.snapshot().usage.units, 12);
  assert.equal(item(r, 'dddddddd', 'd'), true); // needs 8: evict a, b
  assert.deepEqual(r.snapshot().queue.map(x => x.id), ['c', 'd']);
  assert.deepEqual([limits[0].action, limits[0].reason, limits[0].count, limits[0].units, limits[0].incomingUnits], ['evicted', 'units', 2, 8, 8]);
  assert.equal(r.snapshot().usage.units, 12);
});

test('an oversize final is rejected whole: never truncated, queue untouched, no eviction; a final of exactly the cap is read verbatim', async () => {
  const speech = fake(), { r, limits, current } = heldReader(speech, { limits: { maxUnits: 10 } });
  item(r, 'keep', 'a');
  assert.equal(item(r, 'x'.repeat(11), 'big'), false);
  assert.deepEqual(r.snapshot().queue.map(x => x.id), ['a']); assert.deepEqual(r.snapshot().counters, { evicted: 0, rejected: 1, skipped: 0 });
  assert.deepEqual([limits[0].action, limits[0].reason, limits[0].incomingUnits, limits[0].maxUnits], ['rejected', 'oversize', 11, 10]);
  assert.equal(item(r, '😀😀😀😀😀😀', 'wide'), false, 'six emoji are twelve UTF-16 units');
  current.add('exact'); assert.equal(item(r, 'y'.repeat(10), 'exact'), true);
  assert.deepEqual(r.snapshot().queue.map(x => x.id), ['exact'], 'older waiting item evicted to fit; exact fit admitted');
  assert.deepEqual(speech.calls[0].segments, ['y'.repeat(10)]);
});

test('the active item is never evicted or stopped; capacity held only by active text rejects the new final', async () => {
  const speech = fake(), { r, limits, current } = heldReader(speech, { limits: { maxMessages: 2, maxUnits: 500 } });
  current.add('act'); const text = 'a'.repeat(240) + 'b'.repeat(240) + 'c'; // 481 units, 3 segments
  item(r, text, 'act'); const call = speech.calls[0]; call.callbacks.onProgress(1);
  assert.equal(item(r, 'w'.repeat(30), 'w'), false, 'completed segments are still stored, so 481 units remain accounted');
  assert.equal(limits.at(-1).reason, 'capacity'); assert.equal(limits.at(-1).action, 'rejected');
  assert.equal(call.stops, 0); assert.deepEqual(r.snapshot().queue.map(x => [x.id, x.completedSegments]), [['act', 1]]);
  // waiting items that cannot make room are not evicted for a doomed admission
  assert.equal(item(r, 'z'.repeat(10), 'z'), true); assert.equal(item(r, 'q'.repeat(60), 'q'), false);
  assert.deepEqual(r.snapshot().queue.map(x => x.id), ['act', 'z']);
  // message cap with active head: oldest WAITING goes, not the active one
  current.add('n'); const small = heldReader(fake(), { limits: { maxMessages: 2 } });
  small.current.add('act2'); item(small.r, 'speaking', 'act2'); item(small.r, 'w1', 'w1'); item(small.r, 'w2', 'w2');
  assert.deepEqual(small.r.snapshot().queue.map(x => x.id), ['act2', 'w2']);
  call.callbacks.onProgress(2); call.callbacks.onProgress(3); call.resolve({ ok: true, completedSegments: 3 }); await tick();
  assert.deepEqual(r.snapshot().queue.map(x => x.id), ['z']);
});

test('duplicate protection: queued ids stay protected after the recent cache rolls; recent history is bounded insertion-order', async () => {
  const speech = fake(), { r, current } = heldReader(speech, { limits: { maxRecentIds: 3 } });
  item(r, 'held', 'held'); // never eligible, stays queued
  for (let i = 0; i < 8; i++) { current.add('d' + i); item(r, 'done ' + i, 'd' + i); finish(speech.calls.at(-1)); await tick(); }
  assert.equal(r.snapshot().usage.recentIds, 3);
  assert.equal(item(r, 'again', 'held'), false, 'queued id is protected even though history rolled');
  assert.equal(item(r, 'again', 'd7'), false, 'recent completed id is a duplicate');
  assert.equal(item(r, 'again', 'd0'), true, 'ids older than the window are forgotten: this is a finite window, not a forever guarantee');
});

test('long-session history stays within the default 512 anchors and an evicted id is not re-admitted', async () => {
  const speech = fake(), { r, current } = heldReader(speech);
  for (let i = 0; i < 700; i++) { current.add('e' + i); item(r, 'm' + i, 'e' + i); finish(speech.calls.at(-1)); await tick(); }
  assert.equal(r.snapshot().usage.recentIds, 512);
  assert.equal(item(r, 'm', 'e699'), false); assert.equal(item(r, 'm', 'e187'), true);
  const small = heldReader(fake(), { limits: { maxMessages: 1 } });
  item(small.r, 'old', 'old'); item(small.r, 'new', 'new'); assert.equal(item(small.r, 'old', 'old'), false, 'an evicted anchor is not silently re-read');
});

test('a throwing onLimit callback cannot break admission', () => {
  const speech = fake(), r = createFinalReader({ speech, canPlayItem: () => false, limits: { maxMessages: 1 }, onLimit: () => { throw new Error('boom'); } });
  r.enqueue('a', { id: 1 }); assert.equal(r.enqueue('b', { id: 2 }), true); assert.deepEqual(r.snapshot().queue.map(x => x.id), [2]);
});
