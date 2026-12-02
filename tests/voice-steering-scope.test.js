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
    { id: 'd', type: 'custom', customType: 'pi-persona-todos' },
  ]) { branch = [...branch, entry]; assert.equal(scope.permits(ctx), true); }
  const continuation = branch;
  for (const entry of [
    { id: 'u', type: 'message', message: { role: 'user' } },
    { id: 'x', type: 'custom_message', customType: 'unknown' },
    { id: 'y', type: 'custom', customType: 'unknown' },
  ]) { branch = [...continuation, entry]; assert.equal(scope.permits(ctx), false); }
  branch = [{ ...initial[0], id: 'other' }]; assert.equal(scope.permits(ctx), false);
  branch = continuation; pending = true; assert.equal(scope.permits(ctx), false);
  pending = false; session = 'other'; assert.equal(scope.permits(ctx), false);
});
