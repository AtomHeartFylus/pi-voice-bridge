// Harmless wire fixture, NOT a speech engine. No audio/network/descendants.
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
const emit = value => process.stdout.write(JSON.stringify(value) + '\n');
async function main() {
  assert.equal(process.env.OPENAI_API_KEY, undefined);
  assert.equal(process.env.NODE_OPTIONS, undefined);
  const argv = process.argv.slice(2), scenario = argv[1];
  assert.deepEqual(argv, ['--scenario', scenario, '--literal', 'arg with spaces ;$(not-a-command)']);
  assert.ok(['valid', 'no-options', 'segmented', 'delayed-close', 'wrong-order', 'extra-field', 'malformed', 'trailing', 'error-status', 'error-nonzero', 'hold-speaking'].includes(scenario));
  const chunks = []; let count = 0;
  for await (const chunk of process.stdin) {
    count += chunk.length; if (count > 32768) throw Error('Fixture request bound');
    chunks.push(chunk);
  }
  assert.equal(process.stdin.readableEnded, true); // No status before EOF.
  const request = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  const options = { voice: 'fixture-voice', language: 'ja', nested: { level: 2 } };
  const content = scenario === 'segmented' ? { segments: ['Prima café', 'Second 世界'] } : { text: 'Hello 世界 — café' };
  assert.deepEqual(request, { ...content, ...(scenario === 'no-options' ? {} : { options }) });
  if (scenario === 'wrong-order') { emit({ type: 'done' }); return; }
  if (scenario === 'extra-field') { emit({ type: 'synthesizing', extra: true }); return; }
  if (scenario === 'malformed') { process.stdout.write('{oops}\n'); return; }
  // A bridge that drops this frame would accept all remaining valid statuses
  // and normal close. Nonzero exit cannot mask an ignored-error-frame bug.
  if (scenario === 'error-status') emit({ type: 'error' });
  emit({ type: 'synthesizing' });
  if (scenario === 'segmented') {
    for (let index = 0; index < request.segments.length; index++) { emit({ type: 'speaking', index }); emit({ type: 'segment-done', index }); }
  } else emit({ type: 'speaking' });
  if (scenario === 'hold-speaking') {
    // A referenced safety timer keeps the fixture alive; an unsettled top-level
    // promise without handles would exit13 and would not prove cancellation.
    await new Promise(resolve => {
      const timer = setTimeout(() => { process.exitCode = 10; resolve(); }, 10000);
      process.once('SIGTERM', () => { clearTimeout(timer); resolve(); });
    });
    return;
  }
  if (scenario === 'trailing') { process.stdout.write('{"type":"done"'); return; }
  emit({ type: 'done' });
  if (scenario === 'error-nonzero') process.exitCode = 9;
  if (scenario === 'delayed-close') await delay(200);
}
try { await main(); }
catch {
  // Harness assertions are NOT adapter protocol failures. Never report the
  // expected wire error here: that could make a broken negative fixture pass.
  process.stderr.write('C6_FIXTURE_ASSERTION_FAILED\n'); process.exitCode = 86;
}
