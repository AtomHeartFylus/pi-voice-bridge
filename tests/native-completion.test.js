const { test } = require('node:test');
const assert = require('node:assert/strict');
const message = (status = 'done') => ({ role: 'custom', customType: 'pi-persona', display: true, timestamp: 1,
  content: 'Arbitrary worker prose is not provenance', details: { settlement: {
    done: status === 'done' ? 1 : 0, failed: status === 'failed' ? 1 : 0, stopped: status === 'stopped' ? 1 : 0,
    runs: [{ id: 'run-2', status, duration: '<1s' }] } } });
for (const status of ['done', 'failed', 'stopped']) test(`native ${status} snapshot is recognized independently of report text`, async () => {
  const { isNativeCompletionMessage, isNativeCompletionStart } = await import('../spike/native-completion.mjs');
  const m = message(status); assert.equal(isNativeCompletionMessage(m), true);
  assert.equal(isNativeCompletionStart({ type: 'before_agent_start', messageType: 'custom', message: m }), true);
  assert.equal(isNativeCompletionStart({ type: 'before_agent_start', messageType: 'user', message: m }), false);
  m.content = 'Not a heading, not a status keyword'; assert.equal(isNativeCompletionMessage(m), true);
});
const mutations = {
  'no metadata': m => delete m.details,
  'non-native type': m => m.customType = 'other',
  'wrong role': m => m.role = 'user',
  'hidden message': m => m.display = false,
  'no timestamp': m => delete m.timestamp,
  'non-finite timestamp': m => m.timestamp = NaN,
  'empty content': m => m.content = ' ',
  'array content': m => m.content = [{ type: 'text', text: 'native' }],
  'oversize content': m => m.content = 'x'.repeat(65537),
  'zero runs': m => m.details.settlement = { done: 0, failed: 0, stopped: 0, runs: [] },
  'negative count': m => m.details.settlement.done = -1,
  'fractional count': m => m.details.settlement.done = 1.5,
  'wrong count type': m => m.details.settlement.done = '1',
  'unbounded count': m => m.details.settlement.done = 1000001,
  'missing rows': m => m.details.settlement.runs = [],
  'unknown status': m => m.details.settlement.runs[0].status = 'running',
  'inconsistent status counts': m => m.details.settlement.runs[0].status = 'failed',
  'empty run ID': m => m.details.settlement.runs[0].id = '',
  'oversize ID': m => m.details.settlement.runs[0].id = 'x'.repeat(121),
  'malformed duration': m => m.details.settlement.runs[0].duration = 1,
  'duplicate IDs': m => { m.details.settlement.done = 2; m.details.settlement.runs.push({ ...m.details.settlement.runs[0] }); },
};
for (const [name, mutate] of Object.entries(mutations)) test(`reject completion with ${name}`, async () => {
  const { isNativeCompletionMessage } = await import('../spike/native-completion.mjs');
  const m = message(); mutate(m); assert.equal(isNativeCompletionMessage(m), false);
});
test('native producer truncation to 256 rows is accepted only with consistent counts', async () => {
  const { isNativeCompletionMessage } = await import('../spike/native-completion.mjs');
  const m = message(); m.details.settlement.done = 300;
  m.details.settlement.runs = Array.from({ length: 256 }, (_, i) => ({ id: `run-${i}`, status: 'done' }));
  assert.equal(isNativeCompletionMessage(m), true);
  m.details.settlement.runs.push({ id: 'run-256', status: 'done' }); assert.equal(isNativeCompletionMessage(m), false);
});
