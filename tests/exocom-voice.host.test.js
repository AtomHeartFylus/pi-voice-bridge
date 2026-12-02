const { test } = require('node:test');
const assert = require('node:assert/strict');
const load = () => import('../spike/exocom-voice.mjs');
const { loadHostModule } = require('./pi-host.cjs');
const nativeSDK = () => loadHostModule('session');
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
test('native in-memory session persists anchors and inert state without timestamp identity', async () => {
  const { SessionManager } = await nativeSDK();
  const { createExocomCaptureScope } = await load();
  const sm = SessionManager.inMemory();
  const root = sm.appendMessage({ role: 'user', content: [{ type: 'text', text: 'root' }], timestamp: 1 });
  const ctx = { mode: 'tui', sessionManager: sm };
  const s = createExocomCaptureScope(ctx);
  const beforeState = sm.buildSessionContext();
  const state = sm.appendCustomEntry('pi-persona-todos', { todos: [] });
  assert.equal(sm.getLeafId(), state);
  assert.deepEqual(sm.buildSessionContext(), beforeState);
  assert.equal(s.permits(ctx), false);
  assert.equal(s.acceptStart(before(msg()), ctx), true);
  const m = msg();
  const anchor = sm.appendCustomMessageEntry(m.customType, m.content, m.display, m.details);
  const entry = sm.getBranch().at(-1);
  assert.equal(entry.type, 'custom_message'); assert.equal(entry.parentId, state);
  assert.equal(typeof entry.timestamp, 'string'); assert.notEqual(entry.timestamp, m.timestamp);
  assert.equal(entry.message, undefined); assert.equal(entry.content, m.content);
  assert.equal(s.permits(ctx), true);
  sm.appendCustomMessageEntry('pi-persona-clock', '[Session clock]', false);
  assert.equal(s.permits(ctx), true);
  sm.appendMessage({ ...assistant(), timestamp: 2 });
  const projected = sm.buildSessionContext();
  sm.appendCustomEntry('pi-persona-todos', { todos: ['done'] });
  assert.deepEqual(sm.buildSessionContext(), projected);
  assert.equal(s.permits(ctx), true);
  assert.equal(sm.getBranch()[0].id, root); assert.ok(sm.getBranch().some(e => e.id === anchor));
});

test('native custom_message anchor is accepted despite regenerated timestamp', async () => {
  const { SessionManager } = await nativeSDK(); const { createExocomCaptureScope } = await load();
  const sm = SessionManager.inMemory(); const ctx = { mode: 'tui', sessionManager: sm };
  sm.appendMessage({ role: 'user', content: [{ type: 'text', text: 'root' }], timestamp: 1 });
  const s = createExocomCaptureScope(ctx); const m = msg();
  assert.equal(s.acceptStart(before(m), ctx), true);
  sm.appendCustomMessageEntry(m.customType, m.content, m.display, m.details);
  assert.equal(sm.getBranch().at(-1).type, 'custom_message');
  assert.equal(s.permits(ctx), true);
});
