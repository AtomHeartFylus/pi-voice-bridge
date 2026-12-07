import test from 'node:test';
import assert from 'node:assert/strict';
import { FINAL_QUEUE_LIMITS, resolveFinalQueueLimits, createRecentIds } from '../spike/final-queue-policy.mjs';

test('shared defaults are exactly 64 messages, 262144 UTF-16 units and 512 recent anchors, and are immutable', () => {
  assert.deepEqual({ ...FINAL_QUEUE_LIMITS }, { maxMessages: 64, maxUnits: 262144, maxRecentIds: 512 });
  assert.ok(Object.isFrozen(FINAL_QUEUE_LIMITS));
  assert.deepEqual({ ...resolveFinalQueueLimits() }, { ...FINAL_QUEUE_LIMITS });
  assert.deepEqual({ ...resolveFinalQueueLimits({ maxUnits: 5 }) }, { maxMessages: 64, maxUnits: 5, maxRecentIds: 512 });
});

test('overrides must be positive safe integers; unknown keys are rejected', () => {
  for (const bad of [0, -1, 1.5, NaN, Infinity, '3', null]) assert.throws(() => resolveFinalQueueLimits({ maxMessages: bad }), TypeError);
  assert.throws(() => resolveFinalQueueLimits({ maxFoo: 1 }), TypeError);
});

test('recent ids are a bounded insertion-order window, never growing past the limit', () => {
  const r = createRecentIds(3);
  for (const k of ['a', 'b', 'c']) r.add(k);
  r.add('a'); assert.equal(r.size, 3, 're-adding a present key does not grow or refresh it');
  r.add('d'); assert.deepEqual([r.has('a'), r.has('b'), r.has('c'), r.has('d')], [false, true, true, true]);
  for (let i = 0; i < 10000; i++) r.add(i); assert.equal(r.size, 3);
});
