// Real installed-SDK coverage (needs PI_VOICE_PI_ROOT): ordinary session/branch anchors, inert extension state,
// model-visible custom messages and pending-user versus extension custom follow-up semantics. No provider, no audio.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadHostModule } = require('./pi-host.cjs');
const { fixture } = require('./fixtures/voice-runtime-fixture.cjs');
const nativeSDK = () => loadHostModule('session');
const user = (text, timestamp) => ({ role: 'user', content: [{ type: 'text', text }], timestamp });
const assistant = (text, timestamp) => ({ role: 'assistant', content: [{ type: 'text', text }], stopReason: 'stop', timestamp });

test('installed SDK session: extension state is inert, custom messages are model-visible, and scopes follow real entries', async () => {
  const { SessionManager } = await nativeSDK();
  const { createCaptureScope, isAssistantEntryOnBranch } = await import('../spike/voice-context.mjs');
  const { createSteeringCaptureScope } = await import('../spike/voice-steering.mjs');
  const sm = SessionManager.inMemory();
  const root = sm.appendMessage(user('root', 1));
  const ctx = { mode: 'tui', sessionManager: sm, hasPendingMessages: () => false, isIdle: () => true };
  const capture = createCaptureScope(ctx), steering = createSteeringCaptureScope(ctx);
  assert.equal(capture.permits(ctx), true); assert.equal(steering.permits(ctx), true);
  const before = sm.buildSessionContext();
  const state = sm.appendCustomEntry('any-extension', { todos: [] });
  assert.equal(sm.getLeafId(), state); assert.equal(sm.getBranch().at(-1).type, 'custom');
  assert.deepEqual(sm.buildSessionContext(), before, 'SDK custom entries never reach model context');
  assert.equal(capture.permits(ctx), false, 'an idle capture owns exactly one leaf; even inert state ends it');
  assert.equal(steering.permits(ctx), true, 'busy steering tolerates only genuine SDK state entries');
  const answer = sm.appendMessage(assistant('answer', 2));
  assert.equal(steering.permits(ctx), true);
  assert.equal(isAssistantEntryOnBranch(ctx, sm.getSessionId(), answer), true);
  assert.equal(isAssistantEntryOnBranch(ctx, sm.getSessionId(), root), false, 'a user entry is not a reader anchor');
  assert.equal(isAssistantEntryOnBranch(ctx, sm.getSessionId(), state), false);
  const note = sm.appendCustomMessageEntry('exocom_received', 'model-visible peer data', true, { communication: { plane: 'exocom', messages: [{ text: 'x' }] } });
  const entry = sm.getBranch().at(-1);
  assert.equal(entry.id, note); assert.equal(entry.type, 'custom_message'); assert.notEqual(sm.buildSessionContext().messages.length, before.messages.length);
  assert.equal(steering.permits(ctx), false, 'a custom_message is a new model-visible turn, whatever its name or details');
  assert.equal(isAssistantEntryOnBranch(ctx, sm.getSessionId(), note), false);
  assert.equal(sm.getBranch()[0].id, root);
});

test('installed SDK tree navigation removes a queued reader anchor from the current branch', async () => {
  const { SessionManager } = await nativeSDK();
  const { isAssistantEntryOnBranch } = await import('../spike/voice-context.mjs');
  assert.equal(typeof SessionManager.prototype.branch, 'function', 'installed SDK must expose branch navigation');
  const sm = SessionManager.inMemory(); const ctx = { mode: 'tui', sessionManager: sm };
  const root = sm.appendMessage(user('root', 1)); const first = sm.appendMessage(assistant('first branch answer', 2));
  assert.equal(isAssistantEntryOnBranch({ sessionManager: sm }, sm.getSessionId(), first), false, 'missing interactive mode never grants reader permission');
  assert.equal(isAssistantEntryOnBranch({ ...ctx, mode: 'rpc' }, sm.getSessionId(), first), false, 'a real SDK branch does not authorize non-TUI reading');
  assert.equal(isAssistantEntryOnBranch(ctx, sm.getSessionId(), first), true);
  sm.branch(root); const second = sm.appendMessage(assistant('second branch answer', 3));
  assert.equal(sm.getLeafId(), second);
  assert.equal(isAssistantEntryOnBranch(ctx, sm.getSessionId(), first), false, 'text anchored on the abandoned branch must not be read');
  assert.equal(isAssistantEntryOnBranch(ctx, sm.getSessionId(), second), true);
  sm.branch(first); assert.equal(isAssistantEntryOnBranch(ctx, sm.getSessionId(), first), true, 'returning to the branch restores its own anchor');
  assert.equal(isAssistantEntryOnBranch(ctx, sm.getSessionId(), second), false);
});

test('installed SDK custom followUp stays outside user pending count; user queues remain protective for owned playback', async t => {
  const { AgentSession } = await loadHostModule('agent');
  // Use the real session methods/getters, but do not construct a provider or run an agent.
  const s = Object.create(AgentSession.prototype);
  Object.assign(s, { _steeringMessages: [], _followUpMessages: [], _pendingNextTurnMessages: [],
    _isAgentRunActive: false, _isEmittingAgentSettled: false, _eventListeners: [],
    agent: { followUp: m => queued.push(m), steer: m => queued.push(m) } });
  const queued = [], observed = [];
  const pending = () => s.pendingMessageCount > 0; // installed ExtensionRunner wiring
  s._startRun = async run => { observed.push(['idle-start', s.pendingMessageCount, pending(), run.message.role]); };
  const message = { customType: 'extension-note', content: 'peer', display: true, details: { note: 'x' } };
  const opts = { deliverAs: 'followUp', triggerTurn: true };
  await s.sendCustomMessage(message, opts);
  assert.deepEqual(observed, [['idle-start', 0, false, 'custom']]);
  s._isAgentRunActive = true;
  await s.sendCustomMessage(message, opts); await s.sendCustomMessage(message, opts);
  assert.equal(queued.length, 2); assert.ok(queued.every(m => m.role === 'custom'));
  assert.equal(s.pendingMessageCount, 0); assert.equal(pending(), false);
  await s.sendCustomMessage(message, { deliverAs: 'nextTurn', triggerTurn: true });
  assert.equal(s._pendingNextTurnMessages.length, 1); assert.equal(pending(), false);
  const f = await fixture(t); const child = f.record(); f.result(child); f.end('Voice answer'); const a = f.speeches[0];
  f.setPending(pending()); a.state('speaking'); assert.equal(a.stops, 0, 'extension custom followUps are not user input');
  await s._queueSteer('user steer'); assert.equal(s.pendingMessageCount, 1); assert.equal(pending(), true);
  f.setPending(pending()); a.state('speaking'); assert.equal(a.stops, 1, 'queued user input stops playback');
  await s._queueFollowUp('user follow-up'); assert.equal(s.pendingMessageCount, 2); assert.equal(pending(), true);
  assert.deepEqual(queued.map(m => m.role), ['custom', 'custom', 'user', 'user']);
  t.diagnostic('SDK counts: idle=0, custom burst=0, nextTurn=0, user steer=1, user followUp=2');
});
