const { test } = require('node:test');
const assert = require('node:assert/strict');
const load = () => import('../spike/exocom-voice.mjs');
const msg = (n = 1) => ({ role: 'custom', customType: 'exocom_received', display: true, timestamp: n, content: 'delivery', details: { communication: { plane: 'exocom', messages: [{ text: 'hello' }] } } });
const before = m => ({ type: 'before_agent_start', messageType: 'custom', message: m });
const clock = () => ({ role: 'custom', customType: 'pi-persona-clock', display: false, content: '[Session clock]', timestamp: 10 });
const assistant = (stopReason = 'stop', content = [{ type: 'text', text: 'answer' }]) => ({ role: 'assistant', stopReason, content });
function fixture() {
  let leaf = 'root', session = 's', idle = false, pending = false;
  let branch = [{ id: 'root', type: 'message', message: { role: 'user' } }];
  const ctx = { mode: 'tui', sessionManager: { getSessionId: () => session, getLeafId: () => leaf, getBranch: () => branch }, isIdle: () => idle, hasPendingMessages: () => pending };
  return { ctx, setLeaf: x => leaf = x, setSession: x => session = x, setIdle: x => idle = x, setPending: x => pending = x, setBranch: x => branch = x, append: (id, message, type = 'message') => { const entry = type === 'message' && message?.role === 'custom' ? { id, type: 'custom_message', customType: message.customType, content: message.content, display: message.display, details: message.details, timestamp: '2020-01-01T00:00:00.000Z' } : { id, type, message }; branch = [...branch, entry]; leaf = id; } };
}
test('unknown semantic custom context invalidates both capture and Exocom reply ownership', async () => {
  const { createExocomCaptureScope, createExocomReplyTracker } = await load();
  const f = fixture(); const capture = createExocomCaptureScope(f.ctx); capture.acceptStart(before(msg()), f.ctx); f.append('anchor', msg());
  f.append('unknown-context', { role: 'custom', customType: 'unrelated', display: false, content: 'another instruction' });
  assert.equal(capture.permits(f.ctx), false);
  const t = createExocomReplyTracker({ onReply() { assert.fail('unrelated context cannot own an announcement'); } });
  t.beforeAgentStart(before(msg()), f.ctx); t.agentStart({ type: 'agent_start' }, f.ctx); t.messageStart({ type: 'message_start', message: msg() }, f.ctx);
  assert.equal(t.messageStart({ type: 'message_start', message: { role: 'custom', customType: 'unrelated', display: false, content: 'another instruction' } }, f.ctx), false);
});

test('strict native snapshot schema and explicit bounds, never prose inference', async () => {
  const { isExocomMessage: valid, isExocomStart } = await load();
  assert.equal(valid(msg()), true); assert.equal(isExocomStart(before(msg())), true);
  const invalid = [null, { ...msg(), role: 'user' }, { ...msg(), display: false }, { ...msg(), timestamp: NaN }, { ...msg(), content: '' }, { ...msg(), content: 'x'.repeat(65537) }, { ...msg(), details: undefined }, { ...msg(), details: { communication: { plane: 'intercom', messages: [{ text: 'x' }] } } }, { ...msg(), details: { communication: { plane: 'exocom', messages: [] } } }, { ...msg(), details: { communication: { plane: 'exocom', messages: [{ text: 'x'.repeat(8001) }] } } }, { ...msg(), details: { communication: { plane: 'exocom', messages: Array(3).fill({ text: 'x'.repeat(6000) }) } } }, { ...msg(), details: { communication: { plane: 'exocom', messages: [{ text: 'x', id: 3 }] } } }, { ...msg(), details: { communication: { plane: 'exocom', messages: [{ text: 'x' }], omitted: -1 } } }];
  for (const m of invalid) assert.equal(valid(m), false);
  assert.equal(isExocomStart({ ...before(msg()), messageType: 'user' }), false);
  const maximum = msg(); maximum.details.communication.messages = [{ text: 'x'.repeat(8000), from: 'a'.repeat(120), id: 'b'.repeat(120), kind: 'c'.repeat(40) }, { text: 'y'.repeat(8000) }]; maximum.details.communication.omitted = 1; maximum.details.communication.truncated = true;
  assert.equal(valid(maximum), true);
  maximum.details.communication.messages.push({ text: 'z' }); assert.equal(valid(maximum), false);
  maximum.details.communication.messages = Array.from({ length: 64 }, () => ({ text: '' })); assert.equal(valid(maximum), true);
  maximum.details.communication.messages.push({ text: '' }); assert.equal(valid(maximum), false);
});
test('native busy order, semantic anchor, final text only, settled once with reentry', async () => {
  const { createExocomReplyTracker } = await load(); const f = fixture(); const replies = []; let t;
  t = createExocomReplyTracker({ onReply: (text, ctx) => { replies.push(text); assert.equal(t.settled({ type: 'agent_settled', aborted: false }, ctx), false); } });
  assert.equal(t.beforeAgentStart(before(msg()), f.ctx), true); assert.equal(t.agentStart({ type: 'agent_start' }, f.ctx), true);
  for (const m of [{ role: 'system' }, structuredClone(msg()), clock(), assistant('toolUse'), { role: 'toolResult' }]) assert.equal(t.messageStart({ type: 'message_start', message: m }, f.ctx), true);
  assert.equal(t.agentEnd({ type: 'agent_end', messages: [{ role: 'system' }, msg(), clock(), assistant('toolUse'), { role: 'toolResult' }, assistant('stop', [{ type: 'thinking', thinking: 'secret' }, { type: 'text', text: 'answer' }])] }, f.ctx), true);
  assert.deepEqual(replies, []); f.setLeaf('later'); f.setIdle(true); assert.equal(t.settled({ type: 'agent_settled', aborted: false }, f.ctx), true); assert.deepEqual(replies, ['answer']);
});
test('tracker fails closed for unowned, ambiguous, interrupted and unsafe results', async () => {
  const { createExocomReplyTracker } = await load();
  for (const scenario of ['wrong', 'userFirst', 'assistantFirst', 'extraExocom', 'duplicate', 'unknown', 'error', 'length', 'abortedStop', 'retry', 'continuation', 'toolCall', 'empty', 'aborted', 'busy', 'pending', 'session', 'rpc']) {
    const f = fixture(); const replies = []; const t = createExocomReplyTracker({ onReply: x => replies.push(x) });
    if (scenario === 'rpc') f.ctx.mode = 'rpc';
    t.beforeAgentStart(before(scenario === 'wrong' ? { role: 'custom', content: 'exocom' } : msg()), f.ctx); t.agentStart({ type: 'agent_start' }, f.ctx);
    if (scenario === 'userFirst') t.messageStart({ type: 'message_start', message: { role: 'user' } }, f.ctx);
    if (scenario === 'assistantFirst') t.messageStart({ type: 'message_start', message: assistant() }, f.ctx);
    t.messageStart({ type: 'message_start', message: msg() }, f.ctx);
    if (scenario === 'extraExocom') t.messageStart({ type: 'message_start', message: msg(2) }, f.ctx);
    let messages = [msg(), assistant()];
    if (scenario === 'duplicate') messages = [msg(), msg(), assistant()];
    if (scenario === 'unknown') messages = [msg(), { role: 'unknown' }, assistant()];
    if (['error', 'length', 'abortedStop'].includes(scenario)) messages = [msg(), assistant(scenario === 'abortedStop' ? 'aborted' : scenario)];
    if (scenario === 'toolCall') messages = [msg(), assistant('stop', [{ type: 'text', text: 'x' }, { type: 'toolCall' }])];
    if (scenario === 'empty') messages = [msg(), assistant('stop', [{ type: 'thinking' }])];
    if (scenario === 'continuation') messages = [msg(), assistant(), assistant()];
    t.agentEnd({ type: 'agent_end', messages }, f.ctx);
    if (scenario === 'retry') t.agentStart({ type: 'agent_start' }, f.ctx);
    f.setIdle(scenario !== 'busy'); f.setPending(scenario === 'pending'); if (scenario === 'session') f.setSession('other');
    t.settled({ type: 'agent_settled', aborted: scenario === 'aborted' }, f.ctx); assert.deepEqual(replies, [], scenario);
  }
});
test('capture requires registered anchors and exact branch ancestry, allowing repeated runs', async () => {
  const { createExocomCaptureScope } = await load(); const f = fixture(); const s = createExocomCaptureScope(f.ctx);
  assert.equal(s.permits(f.ctx), true); assert.equal(s.hasExocom(), false); assert.equal(s.acceptStart(before(msg()), f.ctx), true);
  f.append('sys', { role: 'system' }); f.append('a', msg()); f.append('answer', assistant()); f.append('tool', { role: 'toolResult' }); assert.equal(s.permits(f.ctx), true);
  assert.equal(s.acceptStart(before(msg(2)), f.ctx), true); f.append('b', msg(2)); assert.equal(s.permits(f.ctx), true); assert.equal(s.hasExocom(), true);
  f.append('other', { ...msg(3), content: 'foreign' }); assert.equal(s.permits(f.ctx), false);
});
test('capture rejects every branch identity and role boundary', async () => {
  const { createExocomCaptureScope } = await load();
  for (const scenario of ['session', 'mode', 'oldleaf', 'prefix', 'leafMismatch', 'user', 'summary', 'compaction', 'contextEdit', 'unknown', 'assistantBefore', 'foreign', 'duplicate', 'missingBranch']) {
    const f = fixture(); const s = createExocomCaptureScope(f.ctx); assert.equal(s.acceptStart(before(msg()), f.ctx), true);
    if (scenario === 'session') f.setSession('other');
    if (scenario === 'mode') f.ctx.mode = 'rpc';
    if (scenario === 'oldleaf') f.setLeaf('different');
    if (scenario === 'prefix') f.setBranch([{ id: 'other', type: 'message', message: { role: 'user' } }]);
    if (scenario === 'leafMismatch') { f.append('a', msg()); f.setLeaf('wrong'); }
    if (scenario === 'user') f.append('a', { role: 'user' });
    if (scenario === 'summary') f.append('a', {}, 'branch_summary');
    if (scenario === 'compaction') f.append('a', {}, 'compaction');
    if (scenario === 'contextEdit') f.append('a', {}, 'context_edit');
    if (scenario === 'unknown') f.append('a', { role: 'alien' });
    if (scenario === 'assistantBefore') f.append('a', assistant());
    if (scenario === 'foreign') f.append('a', { ...msg(2), content: 'foreign' });
    if (scenario === 'duplicate') { f.append('a', msg()); f.append('b', msg()); }
    if (scenario === 'missingBranch') { f.append('a', msg()); delete f.ctx.sessionManager.getBranch; }
    assert.equal(s.permits(f.ctx), false, scenario);
  }
  const f = fixture(); delete f.ctx.sessionManager.getBranch; const s = createExocomCaptureScope(f.ctx); assert.equal(s.permits(f.ctx), true); assert.equal(s.acceptStart(before(msg()), f.ctx), false); f.setLeaf('changed'); assert.equal(s.permits(f.ctx), false);
});
test('capture checks initial leaf, snapshots, malformed starts, and registered multiplicity', async () => {
  const { createExocomCaptureScope } = await load();
  { const f = fixture(); const s = createExocomCaptureScope(f.ctx); f.setLeaf('different'); assert.equal(s.permits(f.ctx), false); assert.equal(s.acceptStart(before(msg()), f.ctx), false); }
  { const f = fixture(); f.setBranch([{ id: 'not-root', type: 'message' }]); const s = createExocomCaptureScope(f.ctx); assert.equal(s.acceptStart(before(msg()), f.ctx), false); }
  { const f = fixture(); const s = createExocomCaptureScope(f.ctx); assert.equal(s.acceptStart(before({ ...msg(), display: false }), f.ctx), false); assert.equal(s.hasExocom(), false); }
  { const f = fixture(); const s = createExocomCaptureScope(f.ctx); assert.equal(s.acceptStart(before(msg()), f.ctx), true); f.append('a', msg()); assert.equal(s.acceptStart(before(msg()), f.ctx), true); f.append('b', msg()); assert.equal(s.permits(f.ctx), true); f.append('c', msg()); assert.equal(s.permits(f.ctx), false); }
  { const f = fixture(); const s = createExocomCaptureScope(f.ctx); assert.equal(s.acceptStart(before(msg()), f.ctx), true); f.append('a', msg()); f.append('b', clock()); f.append('c', { role: 'system' }); assert.equal(s.permits(f.ctx), true); }
});
test('capture admits only inert state before registration and counts timestamp-independent payloads', async () => {
  const { createExocomCaptureScope } = await load();
  for (const type of ['custom_message', 'context_edit', 'branch_summary', 'compaction', 'label', 'session_info', 'message']) {
    const f = fixture(); const s = createExocomCaptureScope(f.ctx);
    f.append('changed', {}, type);
    assert.equal(s.permits(f.ctx), false, type);
    assert.equal(s.acceptStart(before(msg()), f.ctx), false, type);
  }
  const f = fixture(); const s = createExocomCaptureScope(f.ctx);
  f.append('state', {}, 'custom'); assert.equal(s.permits(f.ctx), false);
  assert.equal(s.acceptStart(before(msg(1)), f.ctx), true);
  f.append('a', msg(900)); assert.equal(s.permits(f.ctx), true);
  assert.equal(s.acceptStart(before(msg(2)), f.ctx), true);
  f.append('b', msg(901)); assert.equal(s.permits(f.ctx), true);
  f.append('c', msg(902)); assert.equal(s.permits(f.ctx), false);
  const g = fixture(); const t = createExocomCaptureScope(g.ctx);
  assert.equal(t.acceptStart(before(msg()), g.ctx), true);
  const changed = msg(); changed.details.extra = 'different'; g.append('changed', changed);
  assert.equal(t.permits(g.ctx), false);
});

test('reply ownership rejects semantic fingerprint changes and pre-anchor wrong roles', async () => {
  const { createExocomReplyTracker } = await load();
  for (const alteration of ['timestamp', 'content', 'communication', 'display', 'foreignCustom', 'toolFirst']) {
    const f = fixture(); const replies = []; const t = createExocomReplyTracker({ onReply: text => replies.push(text) });
    assert.equal(t.beforeAgentStart(before(msg()), f.ctx), true); assert.equal(t.agentStart({ type: 'agent_start' }, f.ctx), true);
    let candidate = msg();
    if (alteration === 'timestamp') candidate.timestamp++;
    if (alteration === 'content') candidate.content += '!';
    if (alteration === 'communication') candidate.details.communication.messages[0].text += '!';
    if (alteration === 'display') candidate.display = false;
    if (alteration === 'foreignCustom') candidate = msg(2);
    if (alteration === 'toolFirst') candidate = { role: 'toolResult' };
    assert.equal(t.messageStart({ type: 'message_start', message: candidate }, f.ctx), false, alteration);
    t.agentEnd({ type: 'agent_end', messages: [msg(), assistant()] }, f.ctx); f.setIdle(true); t.settled({ type: 'agent_settled', aborted: false }, f.ctx); assert.deepEqual(replies, []);
  }
});
