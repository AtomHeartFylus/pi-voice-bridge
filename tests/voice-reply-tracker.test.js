const { test } = require('node:test');
const assert = require('node:assert/strict');

async function fixture() {
  const { createVoiceReplyTracker } = await import('../spike/voice-reply-tracker.mjs');
  let time = 100, session = 's', leaf = 'root', editor = '', idle = true, pending = false;
  const replies = [];
  const ctx = { mode: 'tui', sessionManager: { getSessionId: () => session, getLeafId: () => leaf }, isIdle: () => idle, hasPendingMessages: () => pending, ui: { getEditorText: () => editor } };
  const tracker = createVoiceReplyTracker({ onReply: (text, current) => replies.push([text, current]), now: () => time });
  const user = (text = 'hello', timestamp = 123) => ({ role: 'user', content: [{ type: 'text', text }], timestamp });
  const assistant = (text = 'answer', stopReason = 'stop') => ({ role: 'assistant', stopReason, content: [{ type: 'text', text }] });
  const input = (text = 'hello', source = 'extension') => tracker.input({ type: 'input', text, source }, ctx);
  const before = (prompt = 'hello') => { idle = false; return tracker.beforeAgentStart({ type: 'before_agent_start', messageType: 'user', prompt }, ctx); };
  const start = () => tracker.agentStart({ type: 'agent_start' }, ctx);
  const message = (m = user()) => tracker.messageStart({ type: 'message_start', message: m }, ctx);
  const end = (messages = [user(), assistant()]) => tracker.agentEnd({ type: 'agent_end', messages }, ctx);
  const settle = (aborted = false, c = ctx, goIdle = true) => { if (goIdle) idle = true; return tracker.settled({ type: 'agent_settled', aborted }, c); };
  const run = () => { input(); before(); start(); message(); end(); };
  return { tracker, ctx, replies, user, assistant, input, before, start, message, end, settle, run,
    setTime: v => time = v, setSession: v => session = v, setLeaf: v => leaf = v,
    setEditor: v => editor = v, setIdle: v => idle = v, setPending: v => pending = v };
}

test('auto submission delivers once only after settled and permits normal leaf growth', async () => {
  const f = await fixture(); f.tracker.armAuto('hello', f.ctx); f.run();
  assert.deepEqual(f.replies, []); f.setLeaf('new-leaf'); f.settle(); f.settle();
  assert.deepEqual(f.replies, [['answer', f.ctx]]);
});

test('marked draft unchanged and known correction require Enter and interactive input', async () => {
  for (const edit of [false, true]) {
    const f = await fixture(); f.setEditor('hello'); f.tracker.markDraft('hello', f.ctx);
    if (edit) { assert.equal(f.tracker.editDraft('hello', 'hello!', f.ctx), true); f.setEditor('hello!'); }
    const text = edit ? 'hello!' : 'hello'; assert.equal(f.tracker.draftText(f.ctx), text);
    assert.equal(f.tracker.submitDraft(text, f.ctx), true); f.input(text, 'interactive'); f.before(text); f.start(); f.message(f.user(text)); f.end([f.user(text), f.assistant()]); f.settle();
    assert.equal(f.replies.length, 1);
  }
});

test('native busy lifecycle, metadata and read-only draft queries preserve ownership', async () => {
  const f = await fixture();
  f.tracker.armAuto('hello', f.ctx); assert.equal(f.tracker.draftText(f.ctx), undefined);
  f.input(); assert.equal(f.tracker.draftText(f.ctx), undefined);
  assert.equal(f.before(), true); assert.equal(f.ctx.isIdle(), false);
  assert.equal(f.tracker.draftText(f.ctx), undefined); f.start();
  f.message({ role: 'system', content: 'loadout' }); f.message();
  f.message({ role: 'custom', content: 'not spoken' });
  assert.equal(f.tracker.draftText(f.ctx), undefined);
  f.end([{ role: 'system', content: 'loadout' }, f.user(), { role: 'custom', content: 'not spoken' },
    f.assistant('intermediate', 'toolUse'), { role: 'toolResult', content: 'tool text' },
    { role: 'system', content: 'new tools' }, f.assistant('only the final answer')]);
  assert.equal(f.tracker.draftText(f.ctx), undefined);
  assert.deepEqual(f.replies, []); f.settle();
  assert.deepEqual(f.replies, [['only the final answer', f.ctx]]);
});

test('review Enter clears the marker before editor reset without losing pending ownership', async () => {
  const f = await fixture(); f.setEditor('hello'); f.tracker.markDraft('hello', f.ctx);
  const corrected = 'hello\nseconda riga\tcorretta';
  f.setEditor(corrected); assert.equal(f.tracker.editDraft('hello', corrected, f.ctx), true);
  assert.equal(f.tracker.submitDraft(corrected, f.ctx), true); f.setEditor('');
  assert.equal(f.tracker.draftText(f.ctx), undefined);
  f.input(corrected, 'interactive'); f.before(corrected); f.start(); f.message(f.user(corrected));
  f.end([f.user(corrected), f.assistant()]); f.settle(); assert.equal(f.replies.length, 1);
});

test('armed input also expires before a delayed or failed native preflight can attach a later run', async () => {
  const f = await fixture(); f.tracker.armAuto('hello', f.ctx); f.input();
  f.setTime(5100); assert.equal(f.before(), false); f.start(); f.message(); f.end(); f.settle();
  assert.deepEqual(f.replies, []);
});

test('input attribution fails closed for typed, rpc, mismatch, transformations, expiry, or competing input', async () => {
  for (const scenario of ['typed', 'rpc', 'source', 'text', 'transform', 'expiry', 'compete', 'leaf']) {
    const f = await fixture();
    if (scenario !== 'typed') f.tracker.armAuto('hello', f.ctx);
    if (scenario === 'expiry') f.setTime(5100);
    if (scenario === 'leaf') f.setLeaf('other');
    f.input(scenario === 'text' || scenario === 'compete' ? 'foreign' : 'hello', scenario === 'rpc' ? 'rpc' : scenario === 'source' || scenario === 'typed' ? 'interactive' : 'extension');
    if (scenario === 'compete' || scenario === 'expiry') f.input();
    f.before(scenario === 'transform' ? 'changed' : 'hello'); f.start(); f.message(); f.end(); f.settle();
    assert.deepEqual(f.replies, [], scenario);
  }
});

test('draft marker clears on unknown replacement, empty, unsafe edit, mode or scope change', async () => {
  for (const scenario of ['replace', 'submitMismatch', 'empty', 'slash', 'bang', 'control', 'mode', 'session', 'leaf', 'badBefore']) {
    const f = await fixture(); f.setEditor('hello'); f.tracker.markDraft('hello', f.ctx);
    if (scenario === 'replace') f.setEditor('unknown');
    if (scenario === 'submitMismatch') assert.equal(f.tracker.submitDraft('unknown', f.ctx), false);
    if (scenario === 'empty') f.tracker.editDraft('hello', '', f.ctx);
    if (scenario === 'slash') f.tracker.editDraft('hello', '/help', f.ctx);
    if (scenario === 'bang') f.tracker.editDraft('hello', ' !ls', f.ctx);
    if (scenario === 'control') f.tracker.editDraft('hello', 'a\0b', f.ctx);
    if (scenario === 'mode') f.ctx.mode = 'rpc';
    if (scenario === 'session') f.setSession('other');
    if (scenario === 'leaf') f.setLeaf('other');
    if (scenario === 'badBefore') f.tracker.editDraft('not hello', 'hello', f.ctx);
    assert.equal(f.tracker.draftText(f.ctx), undefined, scenario);
  }
});

test('anchor and final assistant select only new safe text; ignore thinking and tool results', async () => {
  const f = await fixture(); f.tracker.armAuto('hello', f.ctx); f.input(); f.before(); f.start(); f.message();
  f.message({ role: 'assistant' }); f.message({ role: 'toolResult' });
  f.end([f.assistant('old'), f.user(), { role: 'toolResult', content: [{ type: 'text', text: 'secret' }] }, { role: 'assistant', stopReason: 'stop', content: [{ type: 'thinking', thinking: 'secret' }, { type: 'text', text: 'one' }, { type: 'text', text: 'two' }] }]); f.settle();
  assert.deepEqual(f.replies, [['one\ntwo', f.ctx]]);
});

test('ambiguous, failed, aborted, retried, or interrupted runs never reply', async () => {
  const cases = ['missingAnchor', 'duplicateAnchor', 'wrongAnchor', 'noTimestamp', 'extraUser', 'unknownRole', 'customBefore', 'error', 'abortedStop', 'length', 'laterError', 'toolCall', 'empty', 'retry', 'continuation', 'aborted', 'switch', 'invalidate', 'pending', 'busy'];
  for (const scenario of cases) {
    const f = await fixture(); f.tracker.armAuto('hello', f.ctx); f.input();
    if (scenario === 'customBefore') f.tracker.beforeAgentStart({ type: 'before_agent_start', messageType: 'custom', message: {} }, f.ctx); else f.before();
    f.start();
    if (scenario !== 'missingAnchor') f.message(scenario === 'noTimestamp' ? { role: 'user', content: 'hello' } : f.user());
    if (scenario === 'extraUser') f.message(f.user('other', 124));
    if (scenario === 'unknownRole') f.message({ role: 'unknownRole', content: 'x' });
    let messages = [f.user(), f.assistant()];
    if (scenario === 'duplicateAnchor') messages = [f.user(), f.user(), f.assistant()];
    if (scenario === 'wrongAnchor') messages = [f.user('hello', 124), f.assistant()];
    if (scenario === 'error') messages = [f.user(), f.assistant('bad', 'error')];
    if (scenario === 'abortedStop') messages = [f.user(), f.assistant('bad', 'aborted')];
    if (scenario === 'length') messages = [f.user(), f.assistant('bad', 'length')];
    if (scenario === 'laterError') messages = [f.user(), f.assistant(), f.assistant('bad', 'error')];
    if (scenario === 'toolCall') messages = [f.user(), { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'partial' }, { type: 'toolCall', name: 'x' }] }];
    if (scenario === 'empty') messages = [f.user(), f.assistant('  ')];
    f.end(messages);
    if (scenario === 'retry' || scenario === 'continuation') f.start();
    if (scenario === 'switch') f.setSession('other');
    if (scenario === 'invalidate') f.tracker.invalidate();
    if (scenario === 'pending') f.setPending(true);
    if (scenario === 'busy') f.setIdle(false);
    f.settle(scenario === 'aborted', f.ctx, scenario !== 'busy'); assert.deepEqual(f.replies, [], scenario);
  }
});

test('no partial message_end delivery, unexpected first message, and lifecycle invalidation', async () => {
  for (const scenario of ['partial', 'assistantFirst', 'branch']) {
    const f = await fixture(); f.tracker.armAuto('hello', f.ctx); f.input(); f.before(); f.start();
    if (scenario === 'assistantFirst') f.message(f.assistant());
    f.message();
    // The tracker has no messageEnd API; partial streaming cannot supply a candidate.
    if (scenario !== 'partial') f.end();
    if (scenario === 'branch') f.tracker.invalidate();
    f.settle(); assert.deepEqual(f.replies, [], scenario);
  }
});

test('callback is reset before reentry; settled receives current context', async () => {
  const { createVoiceReplyTracker } = await import('../spike/voice-reply-tracker.mjs');
  const f = await fixture(); let calls = 0, tracker;
  tracker = createVoiceReplyTracker({ onReply: (text, ctx) => { calls++; assert.equal(ctx, current); tracker.settled({ type: 'agent_settled', aborted: false }, ctx); } });
  const current = { ...f.ctx };
  tracker.armAuto('hello', f.ctx); tracker.input({ type: 'input', source: 'extension', text: 'hello' }, f.ctx);
  tracker.beforeAgentStart({ type: 'before_agent_start', messageType: 'user', prompt: 'hello' }, f.ctx); tracker.agentStart({ type: 'agent_start' }, f.ctx);
  tracker.messageStart({ type: 'message_start', message: f.user() }, f.ctx); tracker.agentEnd({ type: 'agent_end', messages: [f.user(), f.assistant()] }, f.ctx);
  tracker.settled({ type: 'agent_settled', aborted: false }, current); assert.equal(calls, 1);
});
