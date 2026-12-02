const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadHostModule } = require('./pi-host.cjs');
const { fixture } = require('./fixtures/exocom-voice-fixture.cjs');

test('installed SDK custom followUp stays outside user pending count; user queues remain protective', async t => {
  const { AgentSession } = await loadHostModule('agent');
  // Use the real session methods/getters, but do not construct a provider or run an agent.
  const s = Object.create(AgentSession.prototype);
  Object.assign(s, { _steeringMessages: [], _followUpMessages: [], _pendingNextTurnMessages: [],
    _isAgentRunActive: false, _isEmittingAgentSettled: false, _eventListeners: [],
    agent: { followUp: m => queued.push(m), steer: m => queued.push(m) } });
  const queued = [], observed = [];
  const pending = () => s.pendingMessageCount > 0; // installed ExtensionRunner wiring
  s._startRun = async run => { observed.push(['idle-start', s.pendingMessageCount, pending(), run.message.role]); };
  const message = { customType: 'exocom_received', content: 'peer', display: true, details: { communication: { plane: 'exocom', messages: [{ text: 'peer' }] } } };
  const opts = { deliverAs: 'followUp', triggerTurn: true };
  await s.sendCustomMessage(message, opts);
  assert.deepEqual(observed, [['idle-start', 0, false, 'custom']]);
  s._isAgentRunActive = true;
  await s.sendCustomMessage(message, opts); await s.sendCustomMessage(message, opts);
  assert.equal(queued.length, 2); assert.ok(queued.every(m => m.role === 'custom'));
  assert.equal(s.pendingMessageCount, 0); assert.equal(pending(), false);
  await s.sendCustomMessage(message, { deliverAs: 'nextTurn', triggerTurn: true });
  assert.equal(s._pendingNextTurnMessages.length, 1); assert.equal(pending(), false);
  const f = await fixture(t); f.peer(); f.end('A'); const a = f.speeches[0]; f.peer();
  f.setPending(pending()); a.state('speaking'); assert.equal(a.stops, 0);
  await s._queueSteer('user steer'); assert.equal(s.pendingMessageCount, 1); assert.equal(pending(), true);
  f.setPending(pending()); a.state('speaking'); assert.equal(a.stops, 1);
  await s._queueFollowUp('user follow-up'); assert.equal(s.pendingMessageCount, 2); assert.equal(pending(), true);
  assert.deepEqual(queued.map(m => m.role), ['custom', 'custom', 'user', 'user']);
  t.diagnostic('SDK counts: idle=0, custom burst=0, nextTurn=0, user steer=1, user followUp=2');
});
