const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const load = () => import('./windows-setup-process-smoke.mjs');
const ready = { type: 'observer-ready', mode: 'abort', pid: 100, startTime: '2026-11-24T00:00:00Z' };
const stop = { type: 'product-stop-request', mode: 'abort', observerHandleAlreadyOpen: true };
const exits = [{ type: 'parent-close', mode: 'abort', code: 1, signal: null }, { type: 'descendant-exit', mode: 'abort', pid: 100, exitCode: 1 }, { type: 'observer-close', mode: 'abort', code: 0, signal: null, error: null }];

test('stop proof accepts readiness before actual product stop and independent exits', async () => {
  const { assertStopEvidence } = await load();
  assert.doesNotThrow(() => assertStopEvidence([ready, stop, ...exits], 'abort'));
});
test('stop proof rejects observer readiness after actual stop even when all later exits look successful', async () => {
  const { assertStopEvidence } = await load();
  assert.throws(() => assertStopEvidence([{ ...stop, observerHandleAlreadyOpen: false }, ready, { type: 'stop-armed', mode: 'abort' }, ...exits], 'abort'), /observer.*before.*stop|stop.*before.*observer/i);
  assert.throws(() => assertStopEvidence([{ ...stop, observerHandleAlreadyOpen: false }, ready, stop, ...exits], 'abort'), /observer.*before.*stop|stop.*before.*observer/i, 'A later valid-looking request cannot hide the first premature request');
});
test('stop proof rejects missing request, wrong descendant, failed observer and exits before stop', async () => {
  const { assertStopEvidence } = await load();
  for (const events of [[ready, ...exits], [ready, stop, ...exits.map(e => e.type === 'descendant-exit' ? { ...e, pid: 999 } : e)], [ready, stop, ...exits.map(e => e.type === 'observer-close' ? { ...e, code: 7 } : e)], [ready, ...exits, stop]]) assert.throws(() => assertStopEvidence(events, 'abort'));
});
test('smoke CLI through a checkout alias rejects invalid invocation with a durable receipt, not empty exit0', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'voice smoke entry '));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const alias = path.join(directory, 'checkout alias'); fs.symlinkSync(path.resolve(__dirname, '..'), alias, process.platform === 'win32' ? 'junction' : 'dir');
  const evidence = path.join(directory, 'receipts');
  const env = { ...process.env, PI_VOICE_PROCESS_SMOKE_OUTPUT: evidence };
  const result = spawnSync(process.execPath, [path.join(alias, 'tests/windows-setup-process-smoke.mjs'), '--unexpected'],
 { env, encoding: 'utf8', shell: false, timeout: 10000 });
  assert.equal(result.error, undefined); assert.equal(result.status, 1);
  const runs = fs.readdirSync(evidence); assert.equal(runs.length, 1);
  const receipt = JSON.parse(fs.readFileSync(path.join(evidence, runs[0], 'results.json'), 'utf8'));
  assert.equal(receipt.code, 1); assert.equal(receipt.status, 'failed-or-blocked'); assert.deepEqual(receipt.attempts, [], 'No fixture process starts for an invalid invocation');
});
