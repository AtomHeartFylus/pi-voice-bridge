import test from 'node:test';
import assert from 'node:assert/strict';
import { sessionScope, branchSnapshot, createCaptureScope, isAssistantEntryOnBranch } from '../spike/voice-context.mjs';

const user = id => ({ id, type: 'message', message: { role: 'user', content: 'q' } });
const assistant = id => ({ id, type: 'message', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'a' }] } });
function ctx(branch = [user('root')], extra = {}) {
  const state = { session: 's', branch, idle: true, pending: false, mode: 'tui' };
  const value = { get mode() { return state.mode; }, isIdle: () => state.idle, hasPendingMessages: () => state.pending,
    sessionManager: { getSessionId: () => state.session, getLeafId: () => state.branch.at(-1)?.id ?? null, getBranch: () => state.branch }, ...extra };
  return { ctx: value, state };
}

test('session scope needs a TUI context with a real session id and, on request, idle empty queues', () => {
  const { ctx: c, state } = ctx();
  assert.deepEqual(sessionScope(c), { session: 's', leaf: 'root' });
  state.idle = false; assert.equal(sessionScope(c, { idle: true }), undefined); assert.ok(sessionScope(c));
  state.idle = true; state.pending = true; assert.equal(sessionScope(c, { idle: true }), undefined);
  state.pending = false; state.mode = 'rpc'; assert.equal(sessionScope(c), undefined);
  state.mode = 'tui'; state.session = ''; assert.equal(sessionScope(c), undefined);
  assert.equal(sessionScope({ mode: 'tui', sessionManager: { getSessionId() { throw Error('x'); } } }), undefined);
});

test('branch snapshots require unique ids ending at the leaf', () => {
  const { ctx: c, state } = ctx([user('a'), assistant('b')]);
  assert.equal(branchSnapshot(c, 'b').length, 2); assert.equal(branchSnapshot(c, 'a'), undefined);
  state.branch = [user('a'), user('a')]; assert.equal(branchSnapshot(c, 'a'), undefined);
  state.branch = [user('a'), { type: 'message' }]; assert.equal(branchSnapshot(c, 'a'), undefined);
  state.branch = 'nope'; assert.equal(branchSnapshot(c, null), undefined);
});

test('capture scope belongs to exactly one session leaf; every new entry, including inert extension state, ends it', () => {
  const { ctx: c, state } = ctx(); const scope = createCaptureScope(c);
  assert.equal(scope.permits(c), true);
  for (const entry of [{ id: 'state', type: 'custom', customType: 'ext', data: {} }, { id: 'peer', type: 'custom_message', customType: 'exocom_received', content: 'x', display: true, details: { communication: { plane: 'exocom', messages: [{ text: 'x' }] } } }, assistant('answer'), user('typed')]) {
    state.branch = [user('root')]; assert.equal(scope.permits(c), true);
    state.branch = [user('root'), entry]; assert.equal(scope.permits(c), false, entry.type);
  }
  state.branch = [user('root')]; state.session = 'other'; assert.equal(scope.permits(c), false);
  state.session = 's'; state.mode = 'rpc'; assert.equal(scope.permits(c), false);
  state.mode = 'tui'; assert.equal(scope.permits(c), true);
});

test('a scope created from an unusable context never permits anything', () => {
  const bad = { mode: 'rpc', sessionManager: { getSessionId: () => 's', getLeafId: () => 'l' } }, { ctx: good } = ctx();
  assert.equal(createCaptureScope(bad).permits(good), false);
  assert.equal(createCaptureScope({ mode: 'tui', sessionManager: { getSessionId() { throw Error('x'); } } }).permits(good), false);
});

test('only an assistant message entry on the CURRENT branch of the same session anchors reader text', () => {
  const { ctx: c, state } = ctx([user('u'), assistant('a'), { id: 'cm', type: 'custom_message', customType: 'x', content: 'c', display: true }, { id: 'st', type: 'custom', customType: 'x' }]);
  assert.equal(isAssistantEntryOnBranch(c, 's', 'a'), true);
  for (const id of ['u', 'cm', 'st', 'missing', '', undefined]) assert.equal(isAssistantEntryOnBranch(c, 's', id), false, String(id));
  assert.equal(isAssistantEntryOnBranch(c, 'other', 'a'), false);
  state.branch = [user('u'), assistant('sibling')]; assert.equal(isAssistantEntryOnBranch(c, 's', 'a'), false, 'navigation away removes the anchor');
  for (const malformed of [[user('u'), assistant('a'), user('a')], [user('u'), assistant('a'), {}]]) {
    state.branch = malformed; assert.equal(isAssistantEntryOnBranch(c, 's', 'a'), false, 'malformed branch is not provenance');
  }
  state.branch = [user('u'), assistant('a')];
  const mismatchedLeaf = { ...c, sessionManager: { ...c.sessionManager, getLeafId: () => 'sibling' } };
  assert.equal(isAssistantEntryOnBranch(mismatchedLeaf, 's', 'a'), false, 'branch must end at the current leaf');
  state.mode = 'rpc'; assert.equal(isAssistantEntryOnBranch(c, 's', 'a'), false);
  state.mode = 'tui'; state.session = ''; assert.equal(isAssistantEntryOnBranch(c, '', 'a'), false);
  state.session = 's'; state.branch = null; assert.equal(isAssistantEntryOnBranch(c, 's', 'a'), false);
  assert.equal(isAssistantEntryOnBranch({ sessionManager: { getSessionId() { throw Error('x'); } } }, 's', 'a'), false);
});
