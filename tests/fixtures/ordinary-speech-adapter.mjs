// Benign process fixture: no audio, network, or descendants.
import assert from 'node:assert/strict';

try {
  assert.deepEqual(process.argv.slice(2), ['--literal', 'arg with spaces ;$(not-a-command)']);
  assert.equal(process.env.OPENAI_API_KEY, undefined);
  assert.equal(process.env.NODE_OPTIONS, undefined);
  const chunks = []; let length = 0;
  for await (const chunk of process.stdin) {
    length += chunk.length;
    assert.ok(length <= 32768);
    chunks.push(chunk);
  }
  assert.equal(process.stdin.readableEnded, true);
  const raw = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  const request = JSON.parse(raw);
  const first = { segments: Array(16).fill('A'.repeat(512)), options: { voice: 'fixture' } };
  const second = { segments: ['B'.repeat(512), 'C'], options: { voice: 'fixture' } };
  assert.ok(raw === JSON.stringify(first) || raw === JSON.stringify(second));
  assert.deepEqual(request, raw === JSON.stringify(first) ? first : second);
  const emit = frame => process.stdout.write(JSON.stringify(frame) + '\n');
  emit({ type: 'synthesizing' });
  for (let index = 0; index < request.segments.length; index++) {
    emit({ type: 'speaking', index }); emit({ type: 'segment-done', index });
  }
  emit({ type: 'done' });
} catch {
  process.stderr.write('ORDINARY_FIXTURE_ASSERTION_FAILED\n');
  process.exitCode = 86;
}
