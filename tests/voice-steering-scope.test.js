const { test } = require('node:test');
const assert = require('node:assert/strict');

test('steering scope accepts only continuation on the original ordered branch', async () => {
  const { createSteeringCaptureScope } = await import('../spike/voice-steering.mjs');
  let session = 's', pending = false;
  let branch = [{ id: 'root', type: 'message', message: { role: 'user' } }];
  const ctx = { hasPendingMessages: () => pending, sessionManager: {
    getSessionId: () => session, getBranch: () => branch, getLeafId: () => branch.at(-1)?.id ?? null,
  } };
  const scope = createSteeringCaptureScope(ctx);
  const initial = branch;
  assert.equal(scope.permits(ctx), true);
  for (const entry of [
    { id: 'a', type: 'message', message: { role: 'assistant' } },
    { id: 'b', type: 'message', message: { role: 'toolResult' } },
    { id: 'c', type: 'message', message: { role: 'system' } },
    { id: 'd', type: 'custom', customType: 'any-extension-state', data: { n: 1 } }, // SDK `custom` entries are inert state, never model context
    { id: 'e', type: 'custom', customType: 'another-extension', data: {} },
  ]) { branch = [...branch, entry]; assert.equal(scope.permits(ctx), true); }
  const continuation = branch;
  for (const entry of [
    { id: 'u', type: 'message', message: { role: 'user' } },
    { id: 'x', type: 'custom_message', customType: 'unknown' },
    { id: 'z', type: 'custom_message', customType: 'any-extension-state', content: 'model-visible', display: true }, // same name as inert state, but model-visible
    { id: 'l', type: 'label', targetId: 'a', label: 'x' },
    { id: 'm', type: 'compaction' },
    { id: 'n', type: 'context_edit', targetId: 'a', replacement: null },
    { id: 'o', type: 'message', message: { role: 'custom' } },
  ]) { branch = [...continuation, entry]; assert.equal(scope.permits(ctx), false); }
  branch = [{ ...initial[0], id: 'other' }]; assert.equal(scope.permits(ctx), false);
  branch = continuation; pending = true; assert.equal(scope.permits(ctx), false);
  pending = false; session = 'other'; assert.equal(scope.permits(ctx), false);
});
