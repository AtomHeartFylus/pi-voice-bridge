import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createOrchestratorFinalCollector } from '../spike/orchestrator-finals.mjs';

const msg = (text, timestamp = 1, stopReason = 'stop') => ({ role: 'assistant', timestamp, stopReason, content: [{ type: 'thinking', thinking: 'secret' }, { type: 'text', text }] });
const entry = (id, message) => ({ type: 'message', id, message });
const event = message => ({ type: 'agent_end', messages: [message] });
function setup() {
  const state = { session: 's', branch: [] }, delivered = [], unresolved = [];
  const ctx = { sessionManager: { getSessionId: () => state.session, getBranch: () => state.branch }, eligible: true };
  let accept = true;
  const collector = createOrchestratorFinalCollector({ isEligible: c => c.eligible, onFinal: (text, meta) => { if (!accept) return false; delivered.push([text, meta]); return true; }, onUnresolved: x => unresolved.push(x) });
  return { state, ctx, delivered, unresolved, collector, accept: x => { accept = x; } };
}
test('all origins, same text distinct entries, old event deduplicated', () => {
  const s = setup();
  for (const [i, origin] of ['typed', 'voice', 'custom-trigger'].entries()) {
    const m = msg('same', i); s.state.branch.push(entry(String(i), m));
    assert.equal(s.collector.agentEnd({ ...event(m), origin }, s.ctx), true);
    s.collector.agentEnd(event(m), s.ctx);
  }
  assert.deepEqual(s.delivered.map(x => x[1].id), ['0', '1', '2']);
  assert.deepEqual(s.delivered.map(x => x[0]), ['same', 'same', 'same']);
});
test('only last assistant final and text parts; unknown and nonfinal rejected', () => {
  const s = setup(), m = msg('ok'); m.content.push({ type: 'custom', text: 'peer' }, { type: 'toolCall', text: 'tool' });
  s.state.branch.push(entry('a', m)); s.collector.agentEnd(event(m), s.ctx);
  assert.equal(s.delivered[0][0], 'ok');
  for (const reason of ['toolUse', 'error', 'aborted', 'unknown']) assert.equal(s.collector.agentEnd({ type: 'agent_end', messages: [m, msg('bad', 2, reason)] }, s.ctx), false);
  assert.equal(s.collector.agentEnd(event({ role: 'assistant', stopReason: 'stop', content: [{ type: 'thinking', thinking: 'secret' }] }), s.ctx), false);
  const length = msg('truncated', 3, 'length'); s.state.branch.push(entry('b', length)); s.collector.agentEnd(event(length), s.ctx); assert.equal(s.delivered[1][0], 'truncated');
});
test('late anchor, exact clone match, unresolved once and retry', () => {
  const s = setup(), m = msg('late'); s.collector.agentEnd(event(m), s.ctx); s.collector.flush();
  assert.equal(s.unresolved.length, 1); assert.equal(s.collector.snapshot().pending[0].text, 'late');
  s.state.branch.push(entry('x', structuredClone(m))); s.collector.flush();
  assert.equal(s.delivered[0][1].id, 'x'); assert.equal(s.collector.snapshot().pending.length, 0);
});
test('failure remains pending and ingress authorization is checked once', () => {
  const s = setup(), m = msg('safe'); s.state.branch.push(entry('x', m)); s.ctx.eligible = false;
  assert.equal(s.collector.agentEnd(event(m), s.ctx), false); s.ctx.eligible = true; s.accept(false);
  s.collector.agentEnd(event(m), s.ctx); assert.equal(s.collector.snapshot().pending.length, 1);
  s.ctx.eligible = false; s.accept(true); s.collector.flush({}); assert.equal(s.delivered.length, 1);
});
test('session and branch changes cannot reattribute pending work', () => {
  const s = setup(), m = msg('pending'); s.state.branch.push(entry('base', msg('base'))); s.collector.agentEnd(event(m), s.ctx);
  s.state.session = 'other'; s.state.branch.push(entry('x', m)); s.collector.flush(); assert.equal(s.delivered.length, 0);
  s.state.session = 's'; s.state.branch = [entry('other', msg('other')), entry('x', m)]; s.collector.flush(); assert.equal(s.delivered.length, 0);
  s.state.branch = [entry('base', msg('base')), entry('x', m)]; s.collector.flush(); assert.equal(s.delivered.length, 1);
});
test('unresolved earlier final cannot be overtaken by a later anchored final', () => {
  const s = setup(), first = msg('first', 10), second = msg('second', 20);
  s.collector.agentEnd(event(first), s.ctx);
  s.state.branch.push(entry('second', second)); s.collector.agentEnd(event(second), s.ctx);
  assert.equal(s.delivered.length, 0);
  s.state.branch.push(entry('first', first));
  s.collector.flush();
  assert.deepEqual(s.delivered.map(x => x[0]), ['first', 'second']);
});
