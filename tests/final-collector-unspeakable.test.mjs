import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFinalCollector } from '../spike/final-collector.mjs';
import { isSpeakableText, isSpeakableSegment } from '../spike/response-speech.mjs';

const msg = (text, timestamp = 1) => ({ role: 'assistant', timestamp, stopReason: 'stop', content: [{ type: 'text', text }] });
const entry = (id, message) => ({ type: 'message', id, message });
const event = message => ({ type: 'agent_end', messages: [message] });
function setup(limits) {
  const state = { session: 's', branch: [] }, delivered = [], unresolved = [], limitEvents = [], skips = [];
  const ctx = { sessionManager: { getSessionId: () => state.session, getBranch: () => state.branch } };
  const collector = createFinalCollector({ isEligible: () => true, onFinal: (text, meta) => { delivered.push([text, meta]); return true; }, onUnresolved: x => unresolved.push(x), onLimit: e => limitEvents.push(e), onSkip: e => skips.push(e), limits });
  return { state, ctx, delivered, unresolved, limitEvents, skips, collector };
}

test('isSpeakableText: whole-text rule with no length or blank requirement', () => {
  for (const ok of ['hello', 'a\tb', 'a\nb', 'a\r\nb', '', '   ', ' \n ', 'x'.repeat(100000), 'emoji \u{1F600}']) assert.equal(isSpeakableText(ok), true, JSON.stringify(ok.slice(0, 20)));
  const bad = ['a\x00', 'a\x08', 'a\x0b', 'a\x0c', ' \x0b', '\x0c', 'a\x0eb', 'a\x1b[0m', 'a\x7f', 'a\x80', 'a\x9b', 'a\x9f', 'lone \ud800', 'lone \udc00 x'];
  for (const text of bad) assert.equal(isSpeakableText(text), false, JSON.stringify(text));
  for (const nonString of [undefined, null, 7, {}, ['a']]) assert.equal(isSpeakableText(nonString), false);
});
test('isSpeakableSegment keeps its non-blank and 512-unit rules on top of isSpeakableText', () => {
  assert.equal(isSpeakableSegment('a'), true); assert.equal(isSpeakableSegment('a'.repeat(512)), true);
  assert.equal(isSpeakableSegment('a'.repeat(513)), false); assert.equal(isSpeakableSegment(' \n\t'), false); assert.equal(isSpeakableSegment(''), false);
  assert.equal(isSpeakableSegment('a\x0b'), false); assert.equal(isSpeakableSegment('a\ud800'), false);
  for (const text of ['a\x1b', ' \x0c', 'a\x9b']) assert.equal(isSpeakableSegment(text), isSpeakableText(text) && !!text.trim());
});

test('an unspeakable final is skipped at ingress: nothing pending, no unresolved report, no eviction, one text-free onSkip', () => {
  const s = setup(), m = msg('secret\x1b[31m');
  assert.equal(s.collector.agentEnd(event(m), s.ctx), false);
  assert.deepEqual(s.skips, [{ reason: 'unspeakable', units: m.content[0].text.length }]);
  assert.equal(JSON.stringify(s.skips).includes('secret'), false);
  assert.equal(s.collector.snapshot().pending.length, 0);
  assert.equal(s.collector.snapshot().counters.skipped, 1);
  assert.deepEqual(s.limitEvents, []);
  s.collector.flush(); assert.deepEqual(s.unresolved, []);
  s.state.branch.push(entry('x', m)); s.collector.flush(); assert.deepEqual(s.delivered, [], 'a later anchor cannot deliver a skipped final');
});
test('a skipped message object stays deduplicated: a replay produces no second skip', () => {
  const s = setup(), m = msg('bad\x0b');
  s.collector.agentEnd(event(m), s.ctx); s.collector.agentEnd(event(m), s.ctx);
  assert.equal(s.skips.length, 1); assert.equal(s.collector.snapshot().counters.skipped, 1);
});
test('an unspeakable final at a full message limit evicts nothing', () => {
  const s = setup({ maxMessages: 3 });
  for (let i = 0; i < 3; i++) s.collector.agentEnd(event(msg(`ok ${i}`, i + 1)), s.ctx);
  assert.equal(s.collector.agentEnd(event(msg('bad\x1b', 9)), s.ctx), false);
  const snap = s.collector.snapshot();
  assert.deepEqual(snap.pending.map(p => p.text), ['ok 0', 'ok 1', 'ok 2']);
  assert.equal(snap.counters.evicted, 0); assert.equal(snap.counters.skipped, 1); assert.deepEqual(s.limitEvents, []);
});
test('an unspeakable final at the unit limit evicts nothing, and an oversize unspeakable final is a skip, not a rejection', () => {
  const s = setup({ maxUnits: 20 });
  s.collector.agentEnd(event(msg('0123456789', 1)), s.ctx); s.collector.agentEnd(event(msg('abcdefghij', 2)), s.ctx);
  assert.equal(s.collector.agentEnd(event(msg('bad\x1b', 3)), s.ctx), false);
  assert.equal(s.collector.agentEnd(event(msg('x'.repeat(50) + '\x1b', 4)), s.ctx), false);
  const snap = s.collector.snapshot();
  assert.equal(snap.pending.length, 2); assert.equal(snap.counters.evicted, 0); assert.equal(snap.counters.rejected, 0); assert.equal(snap.counters.skipped, 2);
  assert.deepEqual(s.limitEvents, []);
});
test('valid finals still evict as before and tab/CRLF text is admitted', () => {
  const s = setup({ maxMessages: 2 });
  s.collector.agentEnd(event(msg('a\tb\r\nc', 1)), s.ctx); s.collector.agentEnd(event(msg('two', 2)), s.ctx);
  assert.equal(s.collector.agentEnd(event(msg('three', 3)), s.ctx), true);
  assert.deepEqual(s.collector.snapshot().pending.map(p => p.text), ['two', 'three']);
  assert.equal(s.collector.snapshot().counters.evicted, 1); assert.equal(s.collector.snapshot().counters.skipped, 0);
});
test('an unspeakable final with a missing anchor does not block a later valid final', () => {
  const s = setup(), bad = msg('bad\x1b', 1), good = msg('good', 2);
  s.collector.agentEnd(event(bad), s.ctx); s.state.branch.push(entry('g', good)); s.collector.agentEnd(event(good), s.ctx);
  assert.deepEqual(s.delivered.map(x => x[0]), ['good']); assert.deepEqual(s.unresolved, []);
});
test('onSkip is optional and a throwing onSkip cannot break ingress', () => {
  const quiet = createFinalCollector({ isEligible: () => true, onFinal: () => true });
  const ctx = { sessionManager: { getSessionId: () => 's', getBranch: () => [] } };
  assert.equal(quiet.agentEnd(event(msg('bad\x1b')), ctx), false); assert.equal(quiet.snapshot().counters.skipped, 1);
  const loud = createFinalCollector({ isEligible: () => true, onFinal: () => true, onSkip: () => { throw new Error('boom'); } });
  assert.equal(loud.agentEnd(event(msg('bad\x1b')), ctx), false); assert.equal(loud.snapshot().counters.skipped, 1);
});
