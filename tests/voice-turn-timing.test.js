const { test } = require('node:test');
const assert = require('node:assert/strict');
const { fixture } = require('./fixtures/voice-runtime-fixture.cjs');
const tick = () => new Promise(resolve => setImmediate(resolve));
const f7 = '\x1b[18~';
const esc = '\x1b';
const sample = (stage, durationMs) => ({ stage, durationMs });

async function timed(t, options = {}) {
  const readings = [];
  let time = 10000;
  const f = await fixture(t, { 'voice-control': 'off', ...options, timingNow: () => time, onTiming: reading => { readings.push(reading); } });
  return { ...f, readings, advance: ms => { time += ms; } };
}

function begin(f, warm = 11, opening = 17) {
  f.shortcuts.f6(f.ctx);
  const child = f.children.at(-1);
  f.advance(warm); child.emit('message', { type: 'ready' });
  f.advance(opening); child.recording = true; child.emit('message', { type: 'recording' });
  return child;
}

function transcribe(f, child, text) {
  f.key(f7);
  f.advance(13); child.recording = false; child.emit('message', { type: 'processing', reason: 'manual' });
  f.advance(31); child.emit('message', { type: 'result', text });
}

for (const auto of [false, true]) test(`observes the ordinary ${auto ? 'auto-send' : 'edited draft'} path with duration-only records`, async t => {
  const draft = 'private prompt C:\\secret\\sentinel';
  const edited = 'edited private prompt';
  const reply = 'private answer';
  const f = await timed(t, { 'voice-auto-send': auto ? 'on' : 'off', deferSubmission: auto });
  const child = begin(f);
  f.advance(600); transcribe(f, child, draft);
  await tick();
  assert.deepEqual(f.readings, [sample('f6-to-recording', 28)], 'a result frame alone is not a validated transcript');
  assert.equal(f.editor(), '');
  f.advance(19); child.emit('close', 0, null);
  if (auto) {
    assert.deepEqual(f.submissions, [{ text: draft, options: { expandPromptTemplates: false } }]);
    f.advance(41); f.releaseSubmission();
  } else {
    assert.equal(f.editor(), draft); assert.equal(f.submissions.length, 0);
    f.advance(900); f.key('x'); f.setEditor(edited); await tick(); f.submitDraft();
  }
  f.advance(73); f.end(reply);
  const job = f.speeches[0]; assert.equal(job.text, reply);
  f.advance(97); job.state('synthesizing');
  await tick();
  assert.deepEqual(f.readings, [sample('f6-to-recording', 28), sample('f7-to-capture-close', 63),
    sample('f7-to-validated-transcript', 63), sample('submission-to-settled', auto ? 114 : 73)]);
  f.advance(5); job.state('speaking');
  f.advance(9); job.state('speaking');
  f.advance(33); f.key(esc); assert.equal(job.stops, 1);
  await tick(); assert.equal(f.readings.length, 6, 'requesting stop is not closure');
  f.advance(21); job.close({ ok: false, reason: 'cancelled' });
  await tick(); await tick();
  assert.deepEqual(f.readings, [sample('f6-to-recording', 28), sample('f7-to-capture-close', 63), sample('f7-to-validated-transcript', 63),
    sample('submission-to-settled', auto ? 114 : 73), sample('speech-request-to-speaking', 102),
    sample('f6-to-first-speaking', auto ? 907 : 1766), sample('speech-stop-to-close', 21)]);
});

test('silence, dirty editor and a failed child close never earn a validated transcript', async t => {
  const f = await timed(t, { 'voice-auto-send': 'off' });
  for (const kind of ['silence', 'dirty editor', 'failed close']) {
    const child = begin(f); f.key(f7);
    f.advance(12); child.recording = false; child.emit('message', { type: 'processing', reason: 'manual' });
    f.advance(25); child.emit('message', kind === 'silence' ? { type: 'no-speech' } : { type: 'result', text: 'not delivered' });
    if (kind === 'dirty editor') f.setEditor('keep this edit');
    f.advance(14); child.emit('close', kind === 'failed close' ? 1 : 0, null);
    assert.equal(f.editor(), kind === 'dirty editor' ? 'keep this edit' : ''); f.setEditor('');
    await tick();
  }
  assert.equal(f.submissions.length, 0);
  assert.deepEqual(f.readings, Array.from({ length: 3 }, () => [sample('f6-to-recording', 28), sample('f7-to-capture-close', 51)]).flat());
});

test('the recorder timeout may yield a draft but is not F7', async t => {
  const f = await timed(t, { 'voice-auto-send': 'off' }); const child = begin(f);
  f.advance(60000); child.recording = false; child.emit('message', { type: 'processing', reason: 'timeout' });
  f.key(f7); // already transcribing; this F7 does not request a finish
  f.advance(940); child.emit('message', { type: 'result', text: 'actual timeout draft' }); child.emit('close', 0, null);
  await tick();
  assert.equal(f.editor(), 'actual timeout draft');
  assert.deepEqual(f.readings, [sample('f6-to-recording', 28)]);
});

test('the capture deadline requests cancellation, and a late close stays with its original owner', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = await timed(t, { 'voice-auto-send': 'off' });
  f.shortcuts.f6(f.ctx); const old = f.children[0];
  f.advance(240000); t.mock.timers.tick(240000); assert.equal(old.killed, true);
  await tick(); assert.deepEqual(f.readings, []);
  f.changeSession(); f.events.session_start({ type: 'session_start' }, f.ctx);
  f.shortcuts.f6(f.ctx); assert.equal(f.children.length, 1);
  f.advance(40); old.emit('message', { type: 'ready' }); old.emit('message', { type: 'recording' });
  f.advance(9); old.emit('close', null, 'SIGTERM');
  const current = begin(f, 3, 5); assert.notEqual(current, old);
  f.advance(100); f.key(esc); assert.equal(current.killed, true);
  f.advance(17); current.emit('close', null, 'SIGTERM');
  await tick();
  assert.equal(f.editor(), ''); assert.equal(f.submissions.length, 0);
  assert.deepEqual(f.readings, [sample('capture-cancel-to-close', 49), sample('f6-to-recording', 8), sample('capture-cancel-to-close', 17)]);
});

test('unmatched, failed or aborted submissions never borrow a later settlement', async t => {
  const f = await timed(t, { deferSubmission: true });
  let child = begin(f); f.result(child);
  f.advance(20); f.customRun(); f.end('Unrelated final');
  f.advance(53); f.releaseSubmission(); f.end('Late voice final');
  assert.equal(f.speeches.length, 0);
  child = begin(f); f.result(child);
  f.advance(30); f.releaseSubmission(); f.end('Aborted final', { aborted: true });
  assert.equal(f.speeches.length, 0);
  child = begin(f); f.result(child);
  f.advance(14); f.releaseSubmission(); f.end('Matching final');
  await tick();
  assert.deepEqual(f.readings.filter(reading => reading.stage === 'submission-to-settled'), [sample('submission-to-settled', 14)]);
  assert.deepEqual(f.speeches.map(job => job.text), ['Matching final']);
});

test('a synchronous request failure does not retry or attribute a later turn', async t => {
  const f = await timed(t, { submissionThrows: true }); f.result(begin(f));
  f.advance(120); f.customRun(); f.end('Unrelated final'); await tick();
  assert.equal(f.submissions.length, 1); assert.equal(f.speeches.length, 0);
  assert.deepEqual(f.readings, [sample('f6-to-recording', 28), sample('f7-to-capture-close', 0), sample('f7-to-validated-transcript', 0)]);
});

test('failed playback does not invent speaking; a stop timeout does not invent close', async t => {
  const f = await timed(t);
  f.result(begin(f)); f.end('A failed reply');
  const failed = f.speeches[0];
  f.advance(80); failed.state('synthesizing'); failed.close({ ok: false, reason: 'error' });
  await tick(); assert.ok(f.notices.some(text => /playback failed/i.test(text)));
  f.result(begin(f)); f.end('A stopped reply');
  const stopped = f.speeches[1];
  f.advance(40); f.key(esc);
  f.advance(2000); stopped.resolveStop(false); await tick();
  assert.ok(f.notices.some(text => /stop not confirmed/i.test(text)));
  assert.deepEqual(f.readings.filter(reading => reading.stage.startsWith('speech-')), []);
  f.advance(1500); stopped.state('speaking'); failed.state('speaking');
  stopped.close({ ok: false, reason: 'cancelled' }); await tick();
  f.result(begin(f)); f.end('The next reply');
  f.advance(61); f.speeches[2].state('speaking'); await tick();
  assert.deepEqual(f.readings.filter(reading => reading.stage.startsWith('speech-')), [sample('speech-stop-to-close', 3500), sample('speech-request-to-speaking', 61)]);
});

test('F6 includes the wait for foreign playback but does not measure its stop', async t => {
  const f = await timed(t, { foreignAudio: true });
  f.shortcuts.f6(f.ctx); assert.equal(f.children.length, 0);
  f.advance(70); f.key(f7); // revoke the first handoff and its timestamp
  f.advance(100); f.shortcuts.f6(f.ctx); assert.equal(f.children.length, 0);
  f.advance(150); f.closeForeign(); await tick();
  const child = f.children[0]; assert.ok(child);
  f.advance(11); child.emit('message', { type: 'ready' });
  f.advance(17); child.emit('message', { type: 'recording' }); await tick();
  assert.deepEqual(f.readings, [sample('f6-to-recording', 178)]);
});

test('F7 then cancellation times both requests against the same capture close, without validating the transcript', async t => {
  const f = await timed(t); const child = begin(f);
  transcribe(f, child, 'already validated on the wire, but not accepted');
  f.advance(6); f.key(esc); assert.equal(child.killed, true);
  f.advance(20); child.emit('close', 0, null); await tick();
  assert.equal(f.editor(), ''); assert.equal(f.submissions.length, 0);
  assert.deepEqual(f.readings, [sample('f6-to-recording', 28), sample('f7-to-capture-close', 70), sample('capture-cancel-to-close', 20)]);
});

test('only the first speaking frame of a segmented reply completes the turn timing', async t => {
  const scheduled = [];
  const f = await timed(t, { scheduleSpeechBatch: run => scheduled.push(run) });
  f.result(begin(f)); f.end('A sentence for an ordered playback batch. '.repeat(400));
  const first = f.speeches[0];
  f.advance(60); first.state('speaking');
  for (let i = 1; i <= first.segments.length; i++) first.progress(i);
  first.close(); await tick();
  scheduled.shift()();
  f.advance(400); f.speeches[1].state('speaking'); await tick();
  assert.deepEqual(f.readings.filter(r => r.stage === 'f6-to-first-speaking'), [sample('f6-to-first-speaking', 88)]);
});

test('a late callback between segmented tickets cannot earn an acknowledgement for either ticket', async t => {
  const scheduled = [];
  const f = await timed(t, { scheduleSpeechBatch: run => scheduled.push(run) });
  f.result(begin(f)); f.end('A sentence for an ordered playback batch. '.repeat(400));
  const first = f.speeches[0]; assert.ok(first.segments);
  for (let i = 1; i <= first.segments.length; i++) first.progress(i);
  first.close(); await tick();
  assert.equal(scheduled.length, 1);
  f.advance(51); first.state('speaking');
  scheduled.shift()();
  const second = f.speeches[1]; assert.ok(second.segments);
  f.advance(23); first.state('speaking'); second.state('speaking'); second.state('speaking');
  await tick();
  assert.deepEqual(f.readings.filter(reading => reading.stage.startsWith('speech-')), [sample('speech-request-to-speaking', 23)]);
});

test('the clock is unused without a sink; thrown or rejected observer calls cannot affect send or ownership', async t => {
  let clockReads = 0;
  const off = await fixture(t, { timingNow: () => { clockReads++; return 0; } });
  off.result(off.record()); off.end('Uninstrumented answer'); off.closeSpeech(); await tick();
  assert.equal(clockReads, 0);
  let callbacks = 0, childrenAtStopReading;
  const f = await fixture(t, { timingNow: () => ++clockReads, onTiming: ({ stage }) => {
    if (stage === 'speech-stop-to-close') childrenAtStopReading = f.children.length;
    callbacks++; if (callbacks % 2) throw Error('fixture timing sink');
    return Promise.reject(Error('fixture async timing sink'));
  } });
  f.result(f.record()); assert.equal(f.submissions.length, 1); assert.equal(callbacks, 0, 'observer not called on the send stack');
  f.end('Instrumented answer'); f.speeches[0].state('speaking'); f.shortcuts.f6(f.ctx);
  assert.equal(f.speeches[0].stops, 1); assert.equal(f.children.length, 1);
  f.closeSpeech(); await tick(); await tick();
  assert.equal(callbacks, 7);
  assert.equal(childrenAtStopReading, 2, 'handoff proceeds before notifying the sink');
});

test('invalid clock values do not produce samples or block draft delivery', async t => {
  const readings = [];
  const times = [100, 90, Number.NaN, new Error('fixture clock failure')];
  const f = await fixture(t, { 'voice-auto-send': 'off', timingNow: () => {
    const next = times.shift(); if (next instanceof Error) throw next; return next;
  }, onTiming: reading => readings.push(reading) });
  f.result(f.record(), 'Valid draft despite clock'); await tick();
  assert.equal(f.editor(), 'Valid draft despite clock'); assert.deepEqual(readings, []);
});

// TS7: a throwing clock survived the suite (mutant: no try/catch around the clock in timingNow). Backwards, NaN and
// Infinity readings are already covered above; every read here throws, so no stage may emit.
const invalidClocks = { throwing: () => () => { throw new Error('fixture clock failure'); } };
for (const [kind, makeClock] of Object.entries(invalidClocks)) for (const auto of [false, true]) test(`a ${kind} clock leaves ${auto ? 'auto-send' : 'draft'} capture, delivery and playback unaffected and emits no sample`, async t => {
  const readings = [];
  const f = await fixture(t, { 'voice-auto-send': auto ? 'on' : 'off', timingNow: makeClock(), onTiming: reading => readings.push(reading) });
  f.result(f.record(), 'Delivered despite clock'); await tick();
  if (auto) assert.deepEqual(f.submissions, [{ text: 'Delivered despite clock', options: { expandPromptTemplates: false } }]);
  else { assert.equal(f.editor(), 'Delivered despite clock'); assert.equal(f.submissions.length, 0); f.submitDraft(); }
  f.end('Answer despite clock'); assert.equal(f.speeches.length, 1); assert.equal(f.speeches[0].text, 'Answer despite clock');
  f.speeches[0].state('speaking'); f.key(esc); assert.equal(f.speeches[0].stops, 1);
  f.closeSpeech(); await tick(); await tick();
  assert.deepEqual(readings, []);
});
