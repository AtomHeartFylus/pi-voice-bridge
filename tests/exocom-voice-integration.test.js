const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const tick = () => new Promise(resolve => setImmediate(resolve));
const path = require('node:path');
const { fixture } = require('./fixtures/exocom-voice-fixture.cjs');

test('playback survives successive Exocom runs and queued replies play exactly once FIFO after close', async t => {
  const f = await fixture(t); f.peer(); f.end('A'); const a = f.speeches[0];
  f.peer(); assert.equal(a.stops, 0); a.state('synthesizing'); a.state('speaking'); assert.equal(a.stops, 0);
  f.end('B'); f.peer(); f.end('C'); assert.deepEqual(f.speeches.map(job => job.text), ['A']);
  a.close(); await tick(); assert.deepEqual(f.speeches.map(job => job.text), ['A', 'B']);
  f.closeSpeech(); await tick(); assert.deepEqual(f.speeches.map(job => job.text), ['A', 'B', 'C']);
  f.closeSpeech(); await tick(); assert.equal(f.speeches.length, 3);
});

for (const status of ['done', 'failed', 'stopped']) test(`owned voice playback survives native ${status} completion without reading its response`, async t => {
  const f = await fixture(t); const child = f.record(); f.result(child); f.end('Voice A');
  const a = f.speeches[0]; f.completion(status);
  assert.equal(a.stops, 0, 'native completion must not cancel an admitted TTS');
  a.state('synthesizing'); a.state('speaking'); assert.equal(a.stops, 0, 'branch growth from the completion remains permitted');
  f.end('Response to worker'); a.state('speaking'); assert.equal(a.stops, 0);
  a.close(); await tick(); assert.deepEqual(f.speeches.map(job => job.text), ['Voice A'], 'completion response is not newly speech-owned');
});

test('playback survives mixed completion and Exocom runs, but only Exocom adds a spoken response', async t => {
  const f = await fixture(t); f.peer(); f.end('A'); const a = f.speeches[0];
  f.completion('failed'); f.end('Not spoken'); f.peer(); a.state('speaking'); assert.equal(a.stops, 0); f.end('B');
  a.close(); await tick(); assert.deepEqual(f.speeches.map(job => job.text), ['A', 'B']);
});

for (const conflict of ['escape', 'remote', 'input', 'pending', 'branch', 'session', 'owner', 'abort', 'tree']) test(`completion-preserved playback still stops for ${conflict}`, async t => {
  const f = await fixture(t); const child = f.record(); f.result(child); f.end('Voice A'); const a = f.speeches[0]; f.completion();
  assert.equal(a.stops, 0);
  if (conflict === 'escape') f.key('\x1b');
  if (conflict === 'remote') await f.remote('cancel');
  if (conflict === 'input') f.events.input({ type: 'input', source: 'interactive', text: 'new user' }, f.ctx);
  if (conflict === 'pending') { f.setPending(true); a.state('speaking'); }
  if (conflict === 'branch') { f.moveBranch(); a.state('speaking'); }
  if (conflict === 'session') { f.changeSession(); a.state('speaking'); }
  if (conflict === 'owner') f.loseOwner();
  if (conflict === 'abort') f.end('Aborted', { aborted: true });
  if (conflict === 'tree') f.events.session_before_tree({}, f.ctx);
  assert.ok(a.stops > 0);
});

for (const custom of [
  { details: undefined }, { customType: 'generic' }, { display: false },
  { details: { settlement: { done: 1, failed: 0, stopped: 0, runs: [] } } },
  { details: { settlement: { done: 1, failed: 0, stopped: 0, runs: [{ id: 'run-1', status: 'running', duration: '1s' }] } } },
]) test(`generic or malformed completion still interrupts: ${JSON.stringify(custom)}`, async t => {
  const f = await fixture(t); f.peer(); f.end('A'); const a = f.speeches[0]; f.completion('done', custom); assert.ok(a.stops > 0);
});

test('successive native completions preserve playback once without creating more speech', async t => {
  const f = await fixture(t); f.peer(); f.end('A'); const a = f.speeches[0];
  for (const status of ['failed', 'done', 'stopped']) { f.completion(status); a.state('speaking'); f.end('Not spoken'); }
  assert.equal(a.stops, 0); a.close(); await tick(); assert.equal(f.speeches.length, 1);
});

test('mutated completion metadata on the branch is not accepted as the registered start', async t => {
  const f = await fixture(t); f.peer(); f.end('A'); const a = f.speeches[0]; f.completion();
  assert.equal(a.stops, 0); f.tamperCompletion(); a.state('speaking'); assert.equal(a.stops, 1);
});

test('native completion exemption requires the enabled Orchestrator receiver', async t => {
  const f = await fixture(t, { 'voice-orchestrator': 'off' }); const child = f.record(); f.result(child); f.end('Voice A');
  const a = f.speeches[0]; f.completion(); assert.equal(a.stops, 1);
});

test('completion never preserves a microphone capture', async t => {
  const f = await fixture(t); const child = f.record(); f.completion(); assert.equal(child.killed, true);
});

test('long Exocom final remains single-text rejected, never segmented', async t => {
  const f = await fixture(t); const text = 'X'.repeat(4097);
  f.peer(); f.end(text); await tick();
  assert.deepEqual(f.segmentedAttempts, []);
  assert.deepEqual(f.singleAttempts, [text]);
  assert.equal(f.speeches.length, 0);
});

test('Exocom update waits through the entire multi-batch voice reply including child-free gap', async t => {
  const deferred = [];
  const f = await fixture(t, { scheduleSpeechBatch: callback => deferred.push(callback) });
  const text = 'A'.repeat(512 * 16) + 'B'.repeat(512) + 'C';
  const child = f.record(); f.result(child); f.end(text);
  const first = f.speeches[0]; assert.equal(first.segments.length, 16);
  f.peer(); first.state('speaking'); assert.equal(first.stops, 0);
  for (let i = 1; i <= first.segments.length; i++) first.progress(i);
  await tick(); assert.equal(f.speeches.length, 1, 'ACK alone is not close');
  first.close(); await tick();
  assert.equal(deferred.length, 1);
  assert.ok(globalThis[Symbol.for('pi-voice-bridge.ordinary-playback')], 'logical owner persists in gap');
  f.end('Small peer update'); await tick();
  assert.equal(f.speeches.length, 1, 'peer must not start in gap');
  deferred.shift()(); await tick();
  assert.equal(f.speeches.length, 2); const second = f.speeches[1];
  assert.ok(second.segments); assert.equal(first.segments.concat(second.segments).join(''), text);
  for (let i = 1; i <= second.segments.length; i++) second.progress(i);
  await tick(); assert.equal(f.speeches.length, 2);
  second.close(); await tick();
  assert.equal(f.speeches.length, 3); assert.equal(f.speeches[2].text, 'Small peer update');
  assert.equal(f.segmentedAttempts.length, 2); assert.deepEqual(f.singleAttempts, ['Small peer update']);
  f.speeches[2].close(); await tick(); assert.equal(f.speeches.length, 3);
});

test('owned voice response also survives a recognized Exocom turn', async t => {
  const f = await fixture(t); const child = f.record(); f.result(child); f.end('Voice A');
  const a = f.speeches[0]; f.peer(); a.state('speaking'); assert.equal(a.stops, 0);
  f.end('Exocom B'); assert.equal(f.speeches.length, 1); a.close(); await tick();
  assert.deepEqual(f.speeches.map(job => job.text), ['Voice A', 'Exocom B']);
});

for (const conflict of ['unregistered branch growth', 'pending messages']) test(`busy playback still rejects ${conflict}`, async t => {
  const f = await fixture(t); f.peer(); f.end('A'); const a = f.speeches[0]; f.peer();
  if (conflict === 'unregistered branch growth') f.addForeignUser(); else f.setPending(true);
  a.state('synthesizing'); assert.equal(a.stops, 1);
});

test('owner loss stops preserved voice-origin playback', async t => {
  const f = await fixture(t); const child = f.record(); f.result(child); f.end('Voice A');
  const a = f.speeches[0]; f.peer(); assert.equal(a.stops, 0); f.loseOwner(); assert.equal(a.stops, 1);
});

test('close during a verified busy Exocom turn cannot start a queued reply until settlement', async t => {
  const f = await fixture(t); f.peer(); f.end('A'); const a = f.speeches[0];
  f.peer(); f.end('B'); f.peer(); a.state('speaking'); assert.equal(a.stops, 0);
  a.close(); await tick(); assert.deepEqual(f.speeches.map(job => job.text), ['A']);
  f.end('C'); await tick(); assert.deepEqual(f.speeches.map(job => job.text), ['A', 'B']);
  f.closeSpeech(); await tick(); assert.deepEqual(f.speeches.map(job => job.text), ['A', 'B', 'C']);
});

for (const action of ['escape', 'remote', 'ordinary', 'malformed', 'branch', 'session', 'owner']) test(`playback is invalidated by ${action}`, async t => {
  const f = await fixture(t); f.peer(); f.end('A'); const a = f.speeches[0]; f.peer(); f.end('B');
  assert.equal(a.stops, 0, 'second Exocom must preserve playback before invalidation');
  if (action === 'escape') f.key('\x1b');
  if (action === 'remote') assert.equal(await f.remote('cancel'), 'cancel-requested');
  if (action === 'ordinary') f.key('x');
  if (action === 'malformed') f.peer({ details: undefined });
  if (action === 'branch') { f.moveBranch(); f.peer(); }
  if (action === 'session') { f.changeSession(); f.peer(); }
  if (action === 'owner') f.loseOwner();
  assert.ok(a.stops > 0); a.close(); await tick(); assert.equal(f.speeches.length, 1);
});

test('Exocom does not cancel acknowledged recording, and busy transcript waits without reopening mic', async t => {
  const f = await fixture(t); const child = f.record(); f.peer();
  assert.notEqual(child.killed, true, 'trusted Exocom must not kill an acknowledged capture');
  f.result(child); assert.notEqual(child.killed, true); assert.equal(f.submissions.length, 0); assert.equal(f.speeches.length, 0);
  assert.match(f.widget()[0], /waiting|wait/i);
  f.end('Il progetto è pronto'); assert.equal(f.submissions.length, 1); assert.deepEqual(f.submissions[0].options, { expandPromptTemplates: false });
  assert.equal(f.children.length, 1, 'deferred submission never reopens microphone'); assert.equal(f.speeches.length, 0);
  f.end('Risposta alla domanda vocale'); await tick();
  assert.equal(f.speeches[0].text, 'Il progetto è pronto'); f.closeSpeech(); await tick();
  assert.equal(f.speeches[1].text, 'Risposta alla domanda vocale');
});

test('settled Exocom update is retained but never read during capture', async t => {
  const f = await fixture(t); const child = f.record(); f.peer(); f.end('Aggiornamento durante ascolto');
  assert.notEqual(child.killed, true); assert.equal(f.speeches.length, 0);
  f.result(child); assert.equal(f.submissions.length, 1); assert.equal(f.speeches.length, 0);
  f.end('Risposta vocale'); await tick(); assert.equal(f.speeches[0].text, 'Aggiornamento durante ascolto');
});

for (const auto of ['on', 'off']) for (const timing of ['before close', 'after close']) test(`receiver failure ${timing}, auto-send ${auto}, preserves local draft`, async t => {
  const f = await fixture(t, { 'voice-auto-send': auto });
  const child = f.record(); f.peer();
  if (timing === 'before close') f.receiverError();
  f.result(child);
  if (timing === 'after close') f.receiverError();
  f.receiverError(); f.end();
  assert.equal(f.editor(), 'La mia domanda vocale');
  assert.equal(f.submissions.length, 0);
  assert.match(f.widget()[0], /draft/i);
});

for (const timing of ['before close', 'after close']) test(`delayed receiver startup rejection ${timing} preserves local draft without automatic send`, async t => {
  let rejectStartup;
  const receiverStartup = new Promise((_resolve, reject) => { rejectStartup = reject; });
  const f = await fixture(t, { 'voice-auto-send': 'on', receiverStartup });
  const child = f.record(); f.peer();
  if (timing === 'before close') { rejectStartup(new Error('fixture startup rejection')); await tick(); }
  f.result(child);
  if (timing === 'after close') { rejectStartup(new Error('fixture startup rejection')); await tick(); }
  f.end();
  assert.equal(f.submissions.length, 0, 'a receiver startup failure must force local review instead of auto-send');
  assert.equal(f.editor(), 'La mia domanda vocale');
  assert.match(f.widget()[0], /draft/i);
});

test('receiver error discards a retained remote transcript', async t => {
  const f = await fixture(t); const started = f.remote('toggle'); const child = f.children[0];
  child.emit('message', { type: 'ready' }); child.recording = true; child.emit('message', { type: 'recording' });
  assert.equal(await started, 'recording'); f.peer(); f.result(child); f.receiverError(); f.end(); await tick();
  assert.equal(f.editor(), ''); assert.equal(f.submissions.length, 0); assert.equal(f.children.length, 1);
});

test('unconfirmed receiver closure preserves attributed local draft without reviving remote intent', async t => {
  const f = await fixture(t, { unconfirmedClose: true }); const child = f.record(); f.peer(); f.result(child);
  f.receiverError(); await tick(); f.end(); await tick();
  assert.equal(f.editor(), 'La mia domanda vocale'); assert.equal(f.submissions.length, 0);
  assert.ok(f.notices.some(text => /shutdown not confirmed/i.test(text)));
  await f.remote('toggle'); await tick();
  assert.equal(f.receiverStarts(), 1); assert.equal(f.children.length, 1);
  f.key('x'); f.setEditor('Bozza corretta'); f.submitDraft(); f.end('Risposta alla bozza'); await tick();
  assert.equal(f.speeches.length, 1); assert.equal(f.speeches[0].text, 'Risposta alla bozza');
});

for (const fault of ['receiver', 'owner']) test(`${fault} failure cannot overwrite changed editor`, async t => {
  const f = await fixture(t); const child = f.record(); f.peer(); f.result(child);
  if (fault === 'receiver') f.receiverError(); else f.loseOwner();
  f.setEditor('Personal text'); f.end();
  assert.equal(f.editor(), 'Personal text'); assert.equal(f.submissions.length, 0);
});

for (const action of ['branch', 'session', 'cancel']) test(`receiver failure cannot recover after ${action}`, async t => {
  const f = await fixture(t); const child = f.record(); f.peer(); f.result(child); f.receiverError();
  if (action === 'branch') f.moveBranch();
  if (action === 'session') f.changeSession();
  if (action === 'cancel') f.key('\x1b');
  f.end(); assert.equal(f.editor(), ''); assert.equal(f.submissions.length, 0);
});

test('receiver failure retains separate text-only timeout fallback', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = await fixture(t); const child = f.record(); f.peer(); f.result(child); f.receiverError();
  t.mock.timers.tick(30000); assert.equal(f.editor(), 'La mia domanda vocale');
  f.end(); assert.equal(f.submissions.length, 0);
});

test('recovered edited draft reads its matching final but not a typed turn', async t => {
  const f = await fixture(t); const child = f.record(); f.peer(); f.result(child);
  f.receiverError(); f.end();
  f.key('x'); f.setEditor('La mia domanda vocale corretta'); await tick();
  f.submitDraft(); f.end('Risposta alla bozza'); await tick();
  assert.equal(f.speeches.length, 1); assert.equal(f.speeches[0].text, 'Risposta alla bozza');
  f.closeSpeech(); await tick(); f.setEditor('Messaggio digitato'); f.submitDraft(); f.end('Risposta digitata'); await tick();
  assert.equal(f.speeches.length, 1);
});

test('owner loss retains a local transcript for draft review', async t => {
  const f = await fixture(t); const child = f.record(); f.peer(); f.result(child);
  f.loseOwner(); f.end();
  assert.equal(f.editor(), 'La mia domanda vocale'); assert.equal(f.submissions.length, 0);
});

test('review mode retains transcript through Exocom and only inserts after settlement', async t => {
  const f = await fixture(t, { 'voice-auto-send': 'off' }); const child = f.record(); f.peer(); f.result(child);
  assert.equal(f.editor(), ''); assert.equal(f.submissions.length, 0);
  f.end('Aggiornamento della sessione'); await tick(); assert.equal(f.editor(), 'La mia domanda vocale');
  assert.equal(f.submissions.length, 0); assert.equal(f.speeches[0].text, 'Aggiornamento della sessione');
});

for (const flag of ['voice-orchestrator', 'voice-tts']) test(`Exocom TTS is excluded when ${flag} is off`, async t => {
  const f = await fixture(t, { [flag]: 'off' }); f.peer(); f.end(); await tick(); assert.equal(f.speeches.length, 0);
});

test('an idle enabled Orchestrator speaks only final Exocom assistant text at settlement', async t => {
  const f = await fixture(t); f.peer(); assert.equal(f.speeches.length, 0); f.end(); await tick();
  assert.equal(f.speeches.length, 1); assert.equal(f.speeches[0].text, 'Aggiornamento destinato a Filippo');
});

for (const custom of [{ customType: 'pi-persona' }, { details: { communication: { plane: 'intercom', messages: [{ text: 'Peer report' }] } } }, { details: undefined }]) test('unrelated or malformed custom events cannot preserve recording or arm speech', async t => {
  const f = await fixture(t); const child = f.record(); f.peer(custom); assert.equal(child.killed, true);
  f.end(); await tick(); assert.equal(f.speeches.length, 0);
});

test('Exocom during warmup never schedules a late microphone start', async t => {
  const f = await fixture(t); f.shortcuts.f6(f.ctx); const child = f.children[0]; f.peer(); assert.equal(child.killed, true);
  child.emit('message', { type: 'ready' }); assert.deepEqual(child.sent, []);
});

for (const action of ['cancel', 'typing', 'navigation', 'branch']) test(`pending transcript cannot send late after ${action}`, async t => {
  const f = await fixture(t); const child = f.record(); f.peer(); f.result(child);
  if (action === 'cancel') assert.equal(await f.remote('cancel'), 'cancel-requested');
  if (action === 'typing') { f.key('x'); f.setEditor('Testo personale'); }
  if (action === 'navigation') f.events.session_before_tree({}, f.ctx);
  if (action === 'branch') f.moveBranch();
  f.end(); await tick(); assert.equal(f.submissions.length, 0); assert.equal(f.children.length, 1);
  if (action === 'typing') assert.equal(f.editor(), 'Testo personale');
});

test('unexpected branch replacement still cancels a live Exocom-associated recording', async t => {
  const f = await fixture(t); const child = f.record(); f.peer(); f.moveBranch(); f.key('\x1b[18~'); assert.equal(child.killed, true);
});

for (const outcome of [{ aborted: true }, { stopReason: 'error' }, { stopReason: 'length' }]) test('failed or aborted Exocom final output is not read', async t => {
  const f = await fixture(t); f.peer(); f.end('Non leggere', outcome); await tick(); assert.equal(f.speeches.length, 0);
});

test('remote recording ACK remains authoritative and a second G16 finishes during Exocom', async t => {
  const f = await fixture(t); const started = f.remote('toggle'); const child = f.children[0];
  child.emit('message', { type: 'ready' }); child.recording = true; child.emit('message', { type: 'recording' });
  assert.equal(await started, 'recording'); f.peer(); assert.notEqual(child.killed, true);
  assert.equal(await f.remote('toggle'), 'finishing'); assert.equal(child.sent.filter(message => message.type === 'finish').length, 1);
  f.result(child); assert.equal(await f.remote('status'), 'busy'); f.end(); assert.equal(f.submissions.length, 1);
});

test('normal recording timeout can finish while a verified Exocom turn is busy', async t => {
  const f = await fixture(t); const child = f.record(); f.peer(); child.recording = false;
  child.emit('message', { type: 'processing', reason: 'timeout' }); child.emit('message', { type: 'result', text: 'Domanda dopo scadenza' }); child.emit('close', 0, null);
  assert.notEqual(child.killed, true); assert.equal(f.submissions.length, 0); f.end(); assert.equal(f.submissions[0].text, 'Domanda dopo scadenza');
});

test('pending transcript expires into a visible draft and never sends automatically later', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = await fixture(t); const child = f.record(); f.peer(); f.result(child);
  t.mock.timers.tick(30000); assert.equal(f.editor(), 'La mia domanda vocale');
  assert.ok(f.notices.some(text => /timed out/.test(text))); f.end(); await tick(); assert.equal(f.submissions.length, 0);
});

test('multiple settled Exocom updates are bounded while the microphone remains active', async t => {
  const f = await fixture(t, { 'voice-auto-send': 'off' }); const child = f.record();
  for (let index = 1; index <= 5; index++) { f.peer(); f.end(`Aggiornamento ${index}`); assert.notEqual(child.killed, true); }
  assert.equal(f.speeches.length, 0); f.result(child); await tick();
  assert.equal(f.speeches[0].text, 'Aggiornamento 2'); assert.ok(f.notices.some(text => /Too many/.test(text)));
});

test('expired queued announcements stay in text rather than being spoken much later', async t => {
  let time = 1000; t.mock.method(Date, 'now', () => time);
  const f = await fixture(t, { 'voice-auto-send': 'off' }); const child = f.record(); f.peer(); f.end();
  time += 120001; f.result(child); await tick(); assert.equal(f.speeches.length, 0); assert.equal(f.editor(), 'La mia domanda vocale');
});

test('an intervening Exocom run cannot release the fence of a delayed voice submission', async t => {
  const f = await fixture(t, { deferSubmission: true }); const child = f.record(); f.result(child);
  assert.equal(f.submissions.length, 1); f.peer(); f.end('Annuncio successivo alla richiesta vocale');
  assert.equal(f.speeches.length, 0, 'only the owned voice start or expiry may release its speech fence');
  f.releaseSubmission(); f.end('Risposta dopo interposizione'); await tick();
});

test('a queued update wakes on an old audio owner closing without another session event', async t => {
  const f = await fixture(t, { foreignAudio: true }); f.peer(); f.end('Aggiornamento dopo reload');
  assert.equal(f.speeches.length, 0); f.closeForeign(); await tick(); assert.equal(f.speeches.length, 1);
  assert.equal(f.speeches[0].text, 'Aggiornamento dopo reload');
});

test('a queued update also wakes after a microphone owner from the previous runtime closes', async t => {
  const key = Symbol.for('pi-voice-bridge.review-child'); const child = new EventEmitter(); const owner = { child };
  assert.equal(globalThis[key], undefined); globalThis[key] = owner;
  child.once('close', () => { if (globalThis[key] === owner) delete globalThis[key]; });
  t.after(() => child.emit('close'));
  const f = await fixture(t); f.peer(); f.end('Aggiornamento dopo chiusura vecchio microfono'); assert.equal(f.speeches.length, 0);
  child.emit('close'); await tick(); assert.equal(f.speeches.length, 1);
});
