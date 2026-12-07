// Plain-Pi lifecycle regressions: no event bus, no peer extension. Incoming custom-message metadata (including
// historical private-stack lookalikes) never preserves, extends or authorizes capture, playback or speech.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const tick = () => new Promise(resolve => setImmediate(resolve));
const { fixture } = require('./fixtures/voice-runtime-fixture.cjs');
const RUNS = [['arbitrary custom message', 'customRun'], ['historical private-stack lookalike', 'exocomLike']];

for (const [label, run] of RUNS) {
  test(`${label} run stops owned voice playback and its final is never spoken`, async t => {
    const f = await fixture(t); const child = f.record(); f.result(child); f.end('Voice A'); const a = f.speeches[0];
    assert.equal(a.stops, 0); f[run](); assert.ok(a.stops > 0, 'custom runs never preserve playback');
    f.end('Custom run final'); a.close(); await tick(); assert.deepEqual(f.speeches.map(job => job.text), ['Voice A']);
  });
  test(`${label} run without voice ownership speaks nothing, even with auto-send and TTS on`, async t => {
    const f = await fixture(t); f[run](); f.end('Peer final, not attributed'); await tick();
    assert.equal(f.speeches.length, 0); assert.equal(f.singleAttempts.length + f.segmentedAttempts.length, 0);
  });
  test(`${label} run cancels warmup, acknowledged recording and a processing transcript`, async t => {
    let f = await fixture(t); f.shortcuts.f6(f.ctx); let child = f.children[0]; f[run](); assert.equal(child.killed, true);
    child.emit('message', { type: 'ready' }); assert.deepEqual(child.sent, [], 'no late microphone start');
    child.emit('close', 1, null); await tick();
    f = await fixture(t); child = f.record(); f[run](); assert.equal(child.killed, true, 'custom runs never preserve a live capture');
    f.result(child); assert.equal(f.editor(), ''); assert.equal(f.submissions.length, 0);
  });
  test(`${label} run cannot release the speech fence of a delayed voice submission`, async t => {
    const f = await fixture(t, { deferSubmission: true }); const child = f.record(); f.result(child);
    assert.equal(f.submissions.length, 1); f[run](); f.end('Announcement after the voice request');
    assert.equal(f.speeches.length, 0, 'only the owned voice start may release its speech fence');
    f.releaseSubmission(); f.end('Answer after interposition'); await tick();
  });
}

for (const action of ['escape', 'remote', 'ordinary', 'branch', 'session', 'pending', 'state entry']) test(`owned playback is invalidated by ${action}`, async t => {
  const f = await fixture(t); const child = f.record(); f.result(child); f.end('Voice A'); const a = f.speeches[0]; assert.equal(a.stops, 0);
  if (action === 'escape') f.key('\x1b');
  if (action === 'remote') assert.equal(await f.remote('cancel'), 'cancel-requested');
  if (action === 'ordinary') f.key('x');
  if (action === 'branch') { f.moveBranch(); a.state('speaking'); }
  if (action === 'session') { f.changeSession(); a.state('speaking'); }
  if (action === 'pending') { f.setPending(true); a.state('speaking'); }
  if (action === 'state entry') { f.addState(); a.state('speaking'); } // idle playback owns exactly one leaf; extension state also ends it
  assert.ok(a.stops > 0); a.close(); await tick(); assert.equal(f.speeches.length, 1);
});

test('unexpected branch replacement cancels a live recording', async t => {
  const f = await fixture(t); const child = f.record(); f.moveBranch(); f.key('\x1b[18~'); assert.equal(child.killed, true);
});

for (const outcome of [{ aborted: true }, { stopReason: 'error' }, { stopReason: 'length' }]) test('failed or aborted unattributed final output is not read', async t => {
  const f = await fixture(t); f.customRun(); f.end('Do not read', outcome); await tick(); assert.equal(f.speeches.length, 0);
});

for (const auto of ['on', 'off']) for (const timing of ['while recording', 'while transcribing']) test(`receiver failure ${timing}, auto-send ${auto}, preserves local draft`, async t => {
  const f = await fixture(t, { 'voice-auto-send': auto });
  const child = f.record();
  if (timing === 'while recording') f.receiverError();
  f.key('\x1b[18~'); child.recording = false; child.emit('message', { type: 'processing', reason: 'manual' });
  if (timing === 'while transcribing') f.receiverError();
  child.emit('message', { type: 'result', text: 'My voice question' }); child.emit('close', 0, null);
  f.receiverError();
  assert.equal(f.editor(), 'My voice question'); assert.equal(f.submissions.length, 0);
  assert.match(f.widget()[0], /draft/i);
});

for (const timing of ['before close', 'while transcribing']) test(`delayed receiver startup rejection ${timing} preserves local draft without automatic send`, async t => {
  let rejectStartup;
  const receiverStartup = new Promise((_resolve, reject) => { rejectStartup = reject; });
  const f = await fixture(t, { 'voice-auto-send': 'on', receiverStartup });
  const child = f.record();
  if (timing === 'before close') { rejectStartup(new Error('fixture startup rejection')); await tick(); }
  f.key('\x1b[18~'); child.recording = false; child.emit('message', { type: 'processing', reason: 'manual' });
  if (timing === 'while transcribing') { rejectStartup(new Error('fixture startup rejection')); await tick(); }
  child.emit('message', { type: 'result', text: 'My voice question' }); child.emit('close', 0, null);
  assert.equal(f.submissions.length, 0, 'a receiver startup failure must force local review instead of auto-send');
  assert.equal(f.editor(), 'My voice question'); assert.match(f.widget()[0], /draft/i);
});

test('unconfirmed receiver closure preserves the attributed local draft without reviving remote intent', async t => {
  const f = await fixture(t, { unconfirmedClose: true }); const child = f.record();
  f.receiverError(); await tick(); f.result(child, 'My voice question'); await tick();
  assert.equal(f.editor(), 'My voice question'); assert.equal(f.submissions.length, 0);
  assert.ok(f.notices.some(text => /shutdown not confirmed/i.test(text)));
  await f.remote('toggle'); await tick();
  assert.equal(f.receiverStarts(), 1); assert.equal(f.children.length, 1);
  f.key('x'); f.setEditor('Corrected draft'); f.submitDraft(); f.end('Answer to the draft'); await tick();
  assert.equal(f.speeches.length, 1); assert.equal(f.speeches[0].text, 'Answer to the draft');
});

test('receiver failure cannot overwrite a changed editor', async t => {
  const f = await fixture(t); const child = f.record(); f.receiverError(); f.setEditor('Personal text'); f.result(child);
  assert.equal(f.editor(), 'Personal text'); assert.equal(f.submissions.length, 0);
});

for (const action of ['branch', 'session', 'cancel']) test(`receiver failure cannot recover a transcript after ${action}`, async t => {
  const f = await fixture(t); const child = f.record(); f.receiverError();
  if (action === 'branch') f.moveBranch();
  if (action === 'session') f.changeSession();
  if (action === 'cancel') f.key('\x1b');
  f.result(child); assert.equal(f.editor(), ''); assert.equal(f.submissions.length, 0);
});

test('recovered edited draft reads its matching final but not a typed turn', async t => {
  const f = await fixture(t); const child = f.record(); f.receiverError(); f.result(child);
  f.key('x'); f.setEditor('My voice question, corrected'); await tick();
  f.submitDraft(); f.end('Answer to the draft'); await tick();
  assert.equal(f.speeches.length, 1); assert.equal(f.speeches[0].text, 'Answer to the draft');
  f.closeSpeech(); await tick(); f.setEditor('Typed message'); f.submitDraft(); f.end('Typed answer'); await tick();
  assert.equal(f.speeches.length, 1);
});

test('expired queued replies stay in text rather than being spoken much later', async t => {
  let time = 1000; t.mock.method(Date, 'now', () => time);
  const f = await fixture(t, { 'voice-auto-send': 'off', foreignAudio: false }); const child = f.record(); f.result(child); f.submitDraft(); f.startForeignAudio();
  f.end('Reply while another audio owner is busy'); time += 120001; f.closeForeign(); await tick(); assert.equal(f.speeches.length, 0);
});

test('a queued voice reply wakes when an old audio owner closes, without another session event', async t => {
  const f = await fixture(t, { 'voice-auto-send': 'off' }); const child = f.record(); f.result(child); f.submitDraft(); f.startForeignAudio();
  f.end('Reply after reload'); assert.equal(f.speeches.length, 0); f.closeForeign(); await tick();
  assert.equal(f.speeches.length, 1); assert.equal(f.speeches[0].text, 'Reply after reload');
});

test('a queued voice reply also wakes after a microphone owner from the previous runtime closes', async t => {
  const key = Symbol.for('pi-voice-bridge.review-child'); const child = new EventEmitter(); const owner = { child };
  assert.equal(globalThis[key], undefined); globalThis[key] = owner;
  child.once('close', () => { if (globalThis[key] === owner) delete globalThis[key]; });
  t.after(() => child.emit('close'));
  const f = await fixture(t, { 'voice-auto-send': 'on' }); f.events.input({ type: 'input', source: 'extension', text: 'x' }, f.ctx);
  child.emit('close'); const c = f.record(); f.result(c); f.end('Reply after old microphone closed'); await tick();
  assert.equal(f.speeches.length, 1);
});

test('a control fault keeps LATER local captures draft-only until a session reactivation binds successfully', async t => {
  const f = await fixture(t, { 'voice-auto-send': 'on' }); f.receiverError(); await tick();
  const first = f.record(); f.result(first, 'After the fault'); await tick();
  assert.equal(f.editor(), 'After the fault'); assert.equal(f.submissions.length, 0, 'auto-send is downgraded for captures begun after the fault');
  assert.ok(f.notices.some(text => /draft review/i.test(text)));
  f.setEditor(''); const again = f.record(); f.result(again, 'Still after the fault'); await tick();
  assert.equal(f.editor(), 'Still after the fault'); assert.equal(f.submissions.length, 0, 'the downgrade is sticky, not a one-shot');
  f.setEditor(''); await f.events.session_start({ type: 'session_start', reason: 'new' }, f.ctx); await tick();
  assert.equal(f.receiverStarts(), 2, 'explicit reactivation binds a fresh receiver');
  const restored = f.record(); f.result(restored, 'After reactivation'); await tick();
  assert.equal(f.submissions.length, 1); assert.equal(f.submissions[0].text, 'After reactivation');
});

test('an unconfirmed close blocks rebinding and keeps later local captures draft-only', async t => {
  const f = await fixture(t, { 'voice-auto-send': 'on', unconfirmedClose: true }); f.receiverError(); await tick();
  await f.events.session_start({ type: 'session_start', reason: 'new' }, f.ctx); await tick();
  assert.equal(f.receiverStarts(), 1, 'a receiver whose close is unconfirmed is never reused or replaced');
  const child = f.record(); f.result(child, 'No receiver confirmed'); await tick();
  assert.equal(f.editor(), 'No receiver confirmed'); assert.equal(f.submissions.length, 0);
});

test('a startup rejection keeps captures begun afterwards draft-only', async t => {
  let rejectStartup; const receiverStartup = new Promise((_resolve, reject) => { rejectStartup = reject; });
  const f = await fixture(t, { 'voice-auto-send': 'on', receiverStartup }); rejectStartup(new Error('occupied')); await tick();
  const child = f.record(); f.result(child, 'After a failed bind'); await tick();
  assert.equal(f.editor(), 'After a failed bind'); assert.equal(f.submissions.length, 0);
});

test('without a selected receiver, auto-send is never downgraded by control state', async t => {
  const f = await fixture(t, { 'voice-auto-send': 'on', 'voice-control': 'off' }); assert.equal(f.receiverStarts(), 0);
  const child = f.record(); f.result(child, 'Plain local dictation'); await tick(); assert.equal(f.submissions.length, 1);
});
