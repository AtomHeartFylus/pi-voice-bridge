import { test } from 'node:test';
import assert from 'node:assert/strict';
import v8 from 'node:v8';
import vm from 'node:vm';
import { createFinalCollector } from '../spike/final-collector.mjs';

v8.setFlagsFromString('--expose-gc');
const gc = vm.runInNewContext('gc');
const tick = () => new Promise(resolve => setImmediate(resolve));

const msg = (text, timestamp = 1, stopReason = 'stop') => ({ role: 'assistant', timestamp, stopReason, content: [{ type: 'thinking', thinking: 'secret' }, { type: 'text', text }] });
const entry = (id, message) => ({ type: 'message', id, message });
const event = message => ({ type: 'agent_end', messages: [message] });
function setup(limits) {
  const state = { session: 's', branch: [] }, delivered = [], unresolved = [], limitEvents = [];
  const ctx = { sessionManager: { getSessionId: () => state.session, getBranch: () => state.branch }, eligible: true };
  let accept = true;
  const collector = createFinalCollector({ isEligible: c => c.eligible, onFinal: (text, meta) => { if (!accept) return false; delivered.push([text, meta]); return true; }, onUnresolved: x => unresolved.push(x), onLimit: e => limitEvents.push(e), limits });
  return { state, ctx, delivered, unresolved, limitEvents, collector, accept: x => { accept = x; } };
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
test('a final from another branch is never delivered and does not block a final on the current branch', () => {
  const s = setup(), old = msg('old branch', 1), current = msg('current branch', 2);
  s.state.branch = [entry('base', msg('base')), entry('x', msg('x'))];
  assert.equal(s.collector.agentEnd(event(old), s.ctx), true); assert.equal(s.delivered.length, 0, 'not yet anchored');
  s.state.branch = [entry('base', msg('base')), entry('sibling', msg('sibling')), entry('cur', current)]; // tree navigation
  assert.equal(s.collector.agentEnd(event(current), s.ctx), true);
  assert.deepEqual(s.delivered.map(x => [x[0], x[1].id]), [['current branch', 'cur']]);
  assert.deepEqual(s.collector.snapshot().pending.map(x => x.text), ['old branch'], 'kept pending, never read on this branch');
  s.state.branch = [entry('base', msg('base')), entry('x', msg('x')), entry('old', old)]; s.collector.flush();
  assert.deepEqual(s.delivered.map(x => x[0]), ['current branch', 'old branch'], 'delivered only when its own branch returns');
});

test('pending finals are capped by message count, foreign-held ones included; the oldest is evicted once with a text-free event', () => {
  const s = setup({ maxMessages: 2 });
  const m = ['one', 'two', 'three'].map((t, i) => msg('secret ' + t, i + 1));
  s.state.branch = [entry('base', msg('base'))];
  s.collector.agentEnd(event(m[0]), s.ctx); s.collector.agentEnd(event(m[1]), s.ctx); assert.equal(s.limitEvents.length, 0);
  assert.equal(s.collector.agentEnd(event(m[2]), s.ctx), true);
  assert.deepEqual(s.collector.snapshot().pending.map(x => x.text), ['secret two', 'secret three']);
  assert.equal(s.limitEvents.length, 1); const e = s.limitEvents[0];
  assert.deepEqual([e.source, e.action, e.reason, e.count, e.maxMessages, e.pendingMessages], ['collector', 'evicted', 'messages', 1, 2, 2]);
  assert.doesNotMatch(JSON.stringify(e), /secret/);
  s.collector.flush(); s.collector.flush(); assert.equal(s.limitEvents.length, 1, 'flush never re-reports or storms');
  assert.deepEqual(s.collector.snapshot().counters, { evicted: 1, rejected: 0, skipped: 0 });
  s.state.branch.push(entry('x', m[0])); assert.equal(s.collector.agentEnd(event(m[0]), s.ctx), false, 'an evicted message object is not re-admitted'); s.collector.flush();
  assert.equal(s.delivered.length, 0);
});

test('pending finals are capped by UTF-16 units and an oversize final is rejected whole without eviction or repeated events', () => {
  const s = setup({ maxUnits: 10 });
  s.state.branch = [entry('base', msg('base'))];
  const a = msg('aaaa', 1), b = msg('bbbb', 2), c = msg('cccccc', 3), big = msg('😀'.repeat(6), 4);
  s.collector.agentEnd(event(a), s.ctx); s.collector.agentEnd(event(b), s.ctx);
  s.collector.agentEnd(event(c), s.ctx);
  assert.deepEqual(s.collector.snapshot().pending.map(x => x.text), ['bbbb', 'cccccc']);
  assert.deepEqual([s.limitEvents[0].reason, s.limitEvents[0].units, s.limitEvents[0].incomingUnits], ['units', 4, 6]);
  assert.equal(s.collector.agentEnd(event(big), s.ctx), false); assert.equal(s.collector.agentEnd(event(big), s.ctx), false);
  assert.deepEqual(s.limitEvents.slice(1).map(e => [e.action, e.reason, e.incomingUnits]), [['rejected', 'oversize', 12]], 'reported once');
  assert.deepEqual(s.collector.snapshot().pending.map(x => x.text), ['bbbb', 'cccccc']);
  assert.equal(s.collector.snapshot().usage.units, 10);
});

test('delivered-anchor history is a bounded insertion-order window shared across sessions', () => {
  const s = setup({ maxRecentIds: 3 });
  for (let i = 0; i < 6; i++) { const m = msg('t' + i, i); s.state.session = 's' + (i % 2); s.state.branch = [entry('id' + i, m)]; s.collector.agentEnd(event(m), s.ctx); }
  assert.equal(s.delivered.length, 6); assert.equal(s.collector.snapshot().usage.recentIds, 3);
  assert.deepEqual([s.collector.snapshot().limits.maxMessages, s.collector.snapshot().limits.maxUnits, s.collector.snapshot().limits.maxRecentIds], [64, 262144, 3]);
  const clone = structuredClone(s.collector.snapshot()); assert.ok(!('delivered' in clone));
  // recent anchor still deduplicated by a replayed clone; an anchor older than the window is outside the guarantee
  const replay = msg('t5', 5); s.state.session = 's1'; s.state.branch = [entry('id5', replay)]; s.collector.agentEnd(event(replay), s.ctx); assert.equal(s.delivered.length, 6);
  const old = msg('t0', 0); s.state.session = 's0'; s.state.branch = [entry('id0', old)]; s.collector.agentEnd(event(old), s.ctx); assert.equal(s.delivered.length, 7);
});

test('the default delivered history is 512 and a long session stays within it', () => {
  const s = setup();
  for (let i = 0; i < 600; i++) { const m = msg('t' + i, i); s.state.branch = [entry('id' + i, m)]; s.collector.agentEnd(event(m), s.ctx); }
  assert.equal(s.delivered.length, 600); assert.equal(s.collector.snapshot().usage.recentIds, 512); assert.equal(s.collector.snapshot().limits.maxRecentIds, 512);
});

// ---- explicit current context (flush(ctx)) --------------------------------------------------------------------------
function world(session) {
  const st = { session, branch: [] };
  return { st, ctx: { eligible: true, sessionManager: { getSessionId: () => st.session, getBranch: () => st.branch } } };
}
function bare(extra = {}) {
  const delivered = [], unresolved = [], limitEvents = [];
  const collector = createFinalCollector({ isEligible: c => c.eligible, onFinal: (text, meta) => { delivered.push([text, meta.id, meta.session]); return true; }, onUnresolved: x => unresolved.push(x), onLimit: e => limitEvents.push(e), ...extra });
  return { collector, delivered, unresolved, limitEvents };
}

test('flush(ctx) judges items against the ACTUAL current context: a stale item context never makes a foreign item current; B overtakes A, A resumes when returned to', () => {
  const A = world('sA'), B = world('sB'), t = bare();
  A.st.branch = [entry('a0', msg('base A', 1))];
  const mA = msg('A final', 10); assert.equal(t.collector.agentEnd(event(mA), A.ctx), true); assert.equal(t.delivered.length, 0, 'A anchor not persisted yet');
  B.st.branch = [entry('b0', msg('base B', 2))];
  const mB = msg('B final', 20); B.st.branch.push(entry('b1', mB));
  assert.equal(t.collector.agentEnd(event(mB), B.ctx), true);
  assert.deepEqual(t.delivered.map(x => x[0]), ['B final'], 'B is current and is not blocked by the unresolved foreign A item');
  A.st.branch.push(entry('a1', mA)); // A persists later, but A is no longer the current context
  t.collector.flush(B.ctx); t.collector.flush();
  assert.deepEqual(t.delivered.map(x => x[0]), ['B final'], 'neither flush(B) nor the no-arg fallback may use the stale A context');
  const B2 = msg('B second', 30); B.st.branch.push(entry('b2', B2)); t.collector.agentEnd(event(B2), B.ctx);
  assert.deepEqual(t.delivered.map(x => x[0]), ['B final', 'B second']); assert.equal(t.collector.snapshot().pending.length, 1);
  t.collector.flush(A.ctx); // return to A
  assert.deepEqual(t.delivered.map(x => [x[0], x[1], x[2]]), [['B final', 'b1', 'sB'], ['B second', 'b2', 'sB'], ['A final', 'a1', 'sA']]);
  assert.equal(t.collector.snapshot().pending.length, 0);
});

test('a pending item of another session is not delivered by flush(ctx) even when only the stale item context could show it current', () => {
  const A = world('sA'), B = world('sB'), t = bare();
  B.st.branch = [entry('b0', msg('b', 1))]; A.st.branch = [entry('a0', msg('a', 1))];
  const mB = msg('B pending', 5); t.collector.agentEnd(event(mB), B.ctx); B.st.branch.push(entry('b1', mB));
  t.collector.agentEnd(event(msg('A other', 6)), A.ctx); // A becomes the last known current context
  t.collector.flush(A.ctx); assert.equal(t.delivered.length, 0, 'B item is not current in A');
  t.collector.flush(B.ctx); assert.deepEqual(t.delivered.map(x => x[0]), ['B pending']);
});

test('a non-context argument to flush is ignored and falls back to the last known current context; no context at all delivers nothing', () => {
  const A = world('sA'), t = bare(), m = msg('x', 1);
  A.st.branch = [entry('a0', msg('base', 0))]; t.collector.agentEnd(event(m), A.ctx); A.st.branch.push(entry('a1', m));
  t.collector.flush({}); assert.deepEqual(t.delivered.map(x => x[0]), ['x']);
  const empty = bare(); empty.collector.flush(); empty.collector.flush(null); assert.equal(empty.delivered.length, 0);
});

test('flush is not gated on eligibility of the current context (root playback/settings gates own that)', () => {
  const A = world('sA'), t = bare(), m = msg('late', 1);
  A.st.branch = [entry('a0', msg('base', 0))]; t.collector.agentEnd(event(m), A.ctx); A.st.branch.push(entry('a1', m));
  A.ctx.eligible = false; t.collector.flush(A.ctx); assert.deepEqual(t.delivered.map(x => x[0]), ['late']);
});

// ---- bounded provenance --------------------------------------------------------------------------------------------
test('retained provenance is fixed-size and does not grow with the history prefix or non-spoken content', () => {
  const sizes = [];
  for (const [history, hidden] of [[1, 10], [20000, 2_000_000]]) {
    const A = world('sA'), t = bare(), m = msg('visible', 1);
    m.content.push({ type: 'toolCall', arguments: { blob: 'z'.repeat(hidden) } });
    A.st.branch = Array.from({ length: history }, (_, i) => entry('h' + i, msg('h' + i, i)));
    t.collector.agentEnd(event(m), A.ctx);
    const snap = t.collector.snapshot(); assert.equal(snap.pending.length, 1);
    sizes.push(snap.usage.provenanceUnits); assert.equal(snap.pending[0].text, 'visible');
    assert.ok(!JSON.stringify(snap).includes('zzzz'));
  }
  assert.ok(sizes[0] > 0 && sizes[0] === sizes[1], `provenance size is independent of history/hidden content: ${sizes}`);
  assert.ok(sizes[0] <= 512);
});

test('a pending item strongly retains neither its message, its branch array nor its old context', async () => {
  const t = bare(), refs = {}, B = world('sB');
  (() => {
    const A = world('sA'), m = msg('visible', 1); m.content.push({ type: 'thinking', thinking: 'h'.repeat(100000) });
    A.st.branch = [entry('a0', msg('base', 0))];
    refs.message = new WeakRef(m); refs.branch = new WeakRef(A.st.branch); refs.ctx = new WeakRef(A.ctx);
    t.collector.agentEnd(event(m), A.ctx);
  })();
  B.st.branch = [entry('b0', msg('b', 0))]; t.collector.agentEnd(event(msg('other', 3)), B.ctx);
  assert.equal(t.collector.snapshot().pending.length, 2);
  await tick(); gc(); await tick(); gc();
  assert.deepEqual([refs.message.deref(), refs.branch.deref(), refs.ctx.deref()], [undefined, undefined, undefined]);
  assert.equal(t.collector.snapshot().pending[0].text, 'visible');
});

test('exact provenance is preserved with digests: weakly collected message still matches a structural clone; key order is irrelevant; content order, Unicode, timestamp and earlier prefix are not', async () => {
  const mk = () => ({ role: 'assistant', timestamp: 7, stopReason: 'stop', content: [{ type: 'text', text: 'Perché 😀', meta: { a: 1, b: [1, 2, { x: 'é', y: null }] } }, { type: 'thinking', thinking: 'secret' }] });
  const run = (mutate, prefixBranch = null) => {
    const A = world('sA'), t = bare(); A.st.branch = [entry('p0', msg('p0', 0)), entry('p1', msg('p1', 0))];
    (() => t.collector.agentEnd(event(mk()), A.ctx))();
    const clone = mutate(mk());
    A.st.branch = (prefixBranch ?? A.st.branch).concat(entry('x', clone));
    t.collector.flush(A.ctx); return t.delivered.length;
  };
  await tick(); gc();
  assert.equal(run(m => { m.content[0].meta = { b: [1, 2, { y: null, x: 'é' }], a: 1 }; return m; }), 1, 'reordered keys of an exact clone');
  assert.equal(run(m => structuredClone(m)), 1);
  assert.equal(run(m => { m.content.reverse(); return m; }), 0, 'array order matters');
  assert.equal(run(m => { m.content[0].meta.b[2].x = 'e\u0301'; return m; }), 0, 'Unicode normalization differences are different content');
  assert.equal(run(m => { m.content[0].meta.b[0] = '1'; return m; }), 0, 'type differences are different content');
  assert.equal(run(m => { m.content[1].thinking = 'other'; return m; }), 0, 'non-spoken content is part of the proof');
  assert.equal(run(m => { m.timestamp = 8; return m; }), 0);
  assert.equal(run(m => m, [entry('q0', msg('p0', 0)), entry('p1', msg('p1', 0))]), 0, 'same later id but a different earlier prefix is another branch');
  assert.equal(run(m => m, [entry('p0', msg('p0', 0))]), 0, 'a shorter branch does not contain the stored prefix');
  assert.equal(run(m => m, [entry('p0', msg('p0', 0)), entry('p1', msg('p1', 0)), entry('p2', msg('p2', 0))]), 1, 'longer branch extending the exact prefix');
});

test('clone proof never collapses exotic prototypes, sparse arrays or symbolic data into plain JSON', () => {
  const pairs = [
    [new Date(0), {}], [new Map([['a', 1]]), {}],
    [new (class Value { constructor() { this.a = 1; } })(), { a: 1 }],
    [Object.assign(Object.create(null), { a: 1 }), { a: 1 }],
    [Array(1), [undefined]], [Object.assign([1], { extra: true }), [1]],
    [Object.assign({}, { [Symbol('proof')]: true }), {}],
  ];
  for (const [original, replacement] of pairs) {
    const s = setup(), m = msg('same visible text', 45), candidate = msg('same visible text', 45);
    m.content[0].meta = original; candidate.content[0].meta = replacement;
    s.collector.agentEnd(event(m), s.ctx);
    s.state.branch.push(entry('not-an-exact-clone', candidate)); s.collector.flush(s.ctx);
    assert.equal(s.delivered.length, 0, 'non-identical structures cannot supply an anchor proof');
    s.state.branch.push(entry('original', m)); s.collector.flush(s.ctx);
    assert.equal(s.delivered[0]?.[1].id, 'original', 'the original object still supplies an exact identity anchor');
  }
});

// ---- finite dedup window --------------------------------------------------------------------------------------------
test('finite window: a cloned event whose anchor aged out of the history is delivered again; the same object, and clones inside the window, are not', () => {
  const A = world('sA'), t = bare({ limits: { maxRecentIds: 3 } });
  const m = msg('replayable', 1); A.st.branch = [entry('first', m)];
  t.collector.agentEnd(event(m), A.ctx); assert.equal(t.delivered.length, 1);
  assert.equal(t.collector.agentEnd(event(structuredClone(m)), A.ctx), true, 'cloned event within the window is accepted into pending...');
  assert.equal(t.delivered.length, 1, '...but its resolved anchor is a recent duplicate and is dropped');
  assert.equal(t.collector.snapshot().pending.length, 0);
  for (let i = 0; i < 3; i++) { const o = msg('o' + i, 100 + i); A.st.branch.push(entry('o' + i, o)); t.collector.agentEnd(event(o), A.ctx); }
  assert.equal(t.collector.snapshot().usage.recentIds, 3); assert.equal(t.delivered.length, 4);
  assert.equal(t.collector.agentEnd(event(m), A.ctx), false, 'the SAME original object stays suppressed by the WeakSet regardless of age');
  assert.equal(t.collector.agentEnd(event(structuredClone(m)), A.ctx), true);
  assert.deepEqual(t.delivered.map(x => x[0]), ['replayable', 'o0', 'o1', 'o2', 'replayable'], 'documented corner: dedup is a last-N window, not eternal exactly-once');
});

test('finite window: a pending clone resolved late after its anchor aged out is delivered again; resolved inside the window it is dropped; same-entry pending clones deliver once', () => {
  const A = world('sA'), t = bare({ limits: { maxRecentIds: 2 } });
  const m = msg('late clone', 1); A.st.branch = [entry('base', msg('base', 0))];
  const c1 = structuredClone(m), c2 = structuredClone(m);
  t.collector.agentEnd(event(c1), A.ctx); t.collector.agentEnd(event(c2), A.ctx); assert.equal(t.collector.snapshot().pending.length, 2);
  A.st.branch.push(entry('x', m)); t.collector.flush(A.ctx);
  assert.deepEqual(t.delivered.map(x => x[1]), ['x'], 'two pending clones of one entry are delivered once inside the window');
  for (let i = 0; i < 2; i++) { const o = msg('n' + i, 50 + i); A.st.branch.push(entry('n' + i, o)); t.collector.agentEnd(event(o), A.ctx); }
  t.collector.agentEnd(event(structuredClone(m)), A.ctx);
  assert.deepEqual(t.delivered.map(x => x[1]), ['x', 'n0', 'n1', 'x'], 'aged-out anchor is replayed from a new cloned event');
  // Pending first, resolved late: x was delivered, the user navigated to an earlier point of the branch, a cloned event is
  // pending there, other sessions deliver, and the user navigates back to the branch that contains x.
  for (const [others, expectReplay] of [[1, false], [2, true]]) {
    const S = world('sA'), O = world('sO'), u = bare({ limits: { maxRecentIds: 2 } }), orig = msg('late clone', 1);
    S.st.branch = [entry('base', msg('base', 0)), entry('x', orig)]; u.collector.agentEnd(event(orig), S.ctx); assert.equal(u.delivered.length, 1);
    const full = S.st.branch; S.st.branch = [full[0]];
    assert.equal(u.collector.agentEnd(event(structuredClone(orig)), S.ctx), true); assert.equal(u.collector.snapshot().pending.length, 1);
    for (let i = 0; i < others; i++) { const o = msg('o' + i, 60 + i); O.st.branch = [entry('o' + i, o)]; u.collector.agentEnd(event(o), O.ctx); }
    S.st.branch = full; u.collector.flush(S.ctx);
    assert.equal(u.delivered.filter(d => d[1] === 'x').length, expectReplay ? 2 : 1, `others=${others}`);
    assert.equal(u.collector.snapshot().pending.length, 0);
  }
});

test('default 512-anchor window: 511 newer anchors suppress replay; 512 age it out', () => {
  for (const [later, expectReplay] of [[511, false], [512, true]]) {
    const A = world('sA'), t = bare(), m = msg('first', 1); A.st.branch = [entry('first', m)];
    t.collector.agentEnd(event(m), A.ctx);
    for (let i = 0; i < later; i++) { const o = msg('o' + i, 100 + i); A.st.branch.push(entry('o' + i, o)); t.collector.agentEnd(event(o), A.ctx); }
    t.collector.agentEnd(event(structuredClone(m)), A.ctx);
    assert.equal(t.delivered.filter(d => d[0] === 'first').length, expectReplay ? 2 : 1, `later=${later}`);
  }
});
