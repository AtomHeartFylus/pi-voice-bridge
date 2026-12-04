import test from 'node:test';
import assert from 'node:assert/strict';
import { createOrchestratorReader } from '../spike/orchestrator-reader.mjs';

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
  const speech = fake(), statuses = [], r = createOrchestratorReader({ speech, onStatus: state => statuses.push(state) });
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
  const speech = fake(), r = createOrchestratorReader({ speech });
  r.enqueue('hello');
  const first = r.pause('capture'), second = r.pause('user');
  speech.calls[0].resolve({ ok: false, reason: 'cancelled', completedSegments: 0 });
  assert.deepEqual(await Promise.all([first, second]), [true, true]);
  assert.equal(speech.calls[0].stops, 1);
});

test('busy FIFO, identity dedupe and identical text', async () => {
  const speech = fake(); speech.setBusy(true);
  const r = createOrchestratorReader({ speech });
  r.enqueue('same', { id: 1 }); r.enqueue('same', { id: 2 }); assert.equal(r.enqueue('ignored', { id: 1 }), false);
  r.wake(); assert.equal(speech.calls.length, 0); speech.setBusy(false); await tick();
  assert.deepEqual(speech.calls[0].segments, ['same']); finish(speech.calls[0]); await tick();
  assert.deepEqual(speech.calls[1].segments, ['same']); finish(speech.calls[1]); await tick();
  assert.equal(r.snapshot().queue.length, 0);
});

test('interrupt replay, independent holds and delayed failed stop', async () => {
  const speech = fake(), r = createOrchestratorReader({ speech });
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
  const speech = fake(), r = createOrchestratorReader({ speech }); r.enqueue('hello');
  speech.calls[0].resolve({ ok: false, reason: 'broken', completedSegments: 0 }); await tick();
  r.wake(); assert.equal(speech.calls.length, 1); assert.equal(r.snapshot().queue[0].text, 'hello');
  r.resume('error'); speech.calls[1].callbacks.onProgress(2);
  speech.calls[1].resolve({ ok: true, completedSegments: 0 }); await tick();
  assert.ok(r.snapshot().holds.includes('error')); assert.equal(r.snapshot().queue[0].text, 'hello');
});

test('unicode partitions and batching preserve exact content', async () => {
  const speech = fake(), r = createOrchestratorReader({ speech });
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
  const speech = fake(), r = createOrchestratorReader({ speech });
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
  const speech = fake(), r = createOrchestratorReader({ speech });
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
    const speech = fake(), r = createOrchestratorReader({ speech }); r.enqueue('hello');
    if (reason === 'error') { speech.calls[0].stopResult = false; await r.pause(); }
    speech.calls[0].resolve({ ok: false, reason, completedSegments: 0 }); await tick();
    assert.ok(r.snapshot().holds.includes('error')); assert.equal(r.snapshot().queue[0].text, 'hello');
  }
});

test('canPlay and disposal retain pending work', async () => {
  const speech = fake(); let allowed = false;
  const r = createOrchestratorReader({ speech, canPlay: () => allowed }); r.enqueue('pending'); r.wake();
  assert.equal(speech.calls.length, 0); allowed = true; r.wake();
  speech.calls[0].stopResult = false; assert.equal(await r.dispose(), false);
  assert.equal(r.snapshot().queue[0].text, 'pending');
});
