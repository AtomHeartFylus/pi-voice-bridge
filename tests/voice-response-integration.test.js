const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const tick = () => new Promise(resolve => setImmediate(resolve));

async function fixture(t, options = {}) {
  const { install } = await import('../voice-review.ts');
  const events = {}, shortcuts = {}, commands = {}, flags = {}, children = [], speeches = [], submissions = [], notices = [];
  let editor = '', idle = true, pending = false, session = 's', leaf = 'root', listener, widget, busy = !!options.foreignSpeech, runId = 0, currentUser;
  const ctx = { mode: 'tui', hasUI: true, isIdle: () => idle, hasPendingMessages: () => pending,
    sessionManager: { getSessionId: () => session, getLeafId: () => leaf },
    ui: { getEditorText: () => editor, setEditorText: text => { editor = text; }, setWidget: (key, lines) => { assert.equal(key, 'voice-review'); widget = lines; }, setStatus() {}, notify: text => notices.push(text), onTerminalInput: fn => { listener = fn; return () => { listener = undefined; }; } } };
  const play = (content, opts, segmented = false) => {
    if (busy || options.speechThrows) throw Error('private runtime details');
    busy = true;
    const job = { ...(segmented ? { segments: [...content] } : { text: content }), onState: opts.onState, stops: 0, acknowledged: 0 };
    job.progress = count => { job.acknowledged = count; opts.onProgress?.(count); };
    job.closed = new Promise(resolve => { job.close = result => {
      busy = false;
      if (segmented && result.ok && !options.manualProgress) for (let i = job.acknowledged + 1; i <= job.segments.length; i++) job.progress(i);
      if (!options.deferStopResolution) job.resolveStop?.(true);
      resolve(segmented ? { ...result, completedSegments: result.completedSegments ?? job.acknowledged } : result);
    }; });
    speeches.push(job); return job;
  };
  const speech = {
    busy: () => busy,
    whenIdle: () => speeches.at(-1)?.closed ?? options.foreignSpeech?.stopped ?? Promise.resolve(),
    start: (text, opts) => {
      if (typeof text !== 'string' || !text.trim() || text.length > 4096 || !text.isWellFormed() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/u.test(text)) throw Error('invalid single-text speech request');
      return play(text, opts);
    },
    startSegments: (segments, opts) => {
      assert.ok(Array.isArray(segments) && segments.length >= 1 && segments.length <= 16);
      assert.ok(segments.every(text => typeof text === 'string' && text.trim() && text.length <= 512 && text.isWellFormed()));
      return play(segments, opts, true);
    },
    stop: () => {
      if (!busy) return Promise.resolve(true);
      const job = speeches.at(-1);
      if (!job && options.foreignSpeech) {
        const foreign = options.foreignSpeech; foreign.stops = (foreign.stops ?? 0) + 1;
        foreign.stopped ??= new Promise(resolve => { foreign.close = () => { busy = false; resolve(true); }; });
        return foreign.stopped;
      }
      job.stops++;
      options.onStopRequested?.();
      if (options.stopRejects) return Promise.reject(new Error('stop failed'));
      if (options.stopUnconfirmed) return Promise.resolve(false);
      job.stopping ??= new Promise(resolve => { job.resolveStop = resolve; }); return job.stopping;
    },
  };
  const startRun = (text, source = 'interactive', messageType = 'user') => {
    events.input({ type: 'input', text, source }, ctx);
    idle = false; // Real _startRun marks the session busy BEFORE before_agent_start.
    events.before_agent_start({ type: 'before_agent_start', messageType, prompt: text }, ctx);
    events.agent_start?.({ type: 'agent_start' }, ctx);
    currentUser = { role: 'user', content: [{ type: 'text', text }], timestamp: ++runId };
    for (const message of [{ role: 'system', content: 'tool declarations' }, currentUser, { role: 'custom', content: 'context not to read' }]) events.message_start?.({ type: 'message_start', message }, ctx);
    leaf = `user-${runId}`;
  };
  const reply = (text = 'Risposta finale con file JSON e \\.', extra = {}) => {
    const messages = [{ role: 'system', content: 'system' }, currentUser, { role: 'custom', content: 'private context' },
      { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'text', text: 'intermediate' }, { type: 'toolCall', name: 'tool' }] },
      { role: 'toolResult', content: [{ type: 'text', text: 'tool output' }] },
      { role: 'assistant', stopReason: extra.stopReason ?? 'stop', content: [{ type: 'thinking', thinking: 'private thought' }, { type: 'text', text }] }];
    const original = structuredClone(messages); leaf = `reply-${runId}`;
    events.agent_end?.({ type: 'agent_end', messages }, ctx);
    assert.equal(speeches.length, extra.previous ?? 0, 'agent_end is not permission to speak');
    idle = true; events.agent_settled?.({ type: 'agent_settled', aborted: extra.aborted ?? false }, ctx);
    assert.deepEqual(messages, original, 'displayed response, thought and tool content are never rewritten');
  };
  const pi = { events: { emit(name, query) { if (name === 'pi-persona:memory-owner:v1' && options.persona) query.respond({ version: 1, provider: 'pi-persona', sessionId: query.sessionId, persona: options.persona, ready: true }); }, on() { return () => {}; } },
    registerFlag: (name, spec) => { flags[name] = spec; }, getFlag: name => Object.hasOwn(options.flags || {}, name) ? options.flags[name] : flags[name]?.default,
    on: (name, fn) => { events[name] = fn; }, registerShortcut: (key, spec) => { shortcuts[key] = spec.handler; }, registerCommand: (name, spec) => { commands[name] = spec.handler; },
    sendUserMessage: (text, opts) => { submissions.push({ text, opts }); startRun(text, 'extension'); } };
  const spawn = () => {
    const child = new EventEmitter(); child.connected = true; child.send = () => {}; child.kill = () => { child.killed = true; return true; }; children.push(child); return child;
  };
  const keys = { f6: '\x1b[17~', f7: '\x1b[18~', escape: '\x1b', enter: '\r' };
  install(pi, { spawn, speech: options.speech ?? speech, scheduleSpeechBatch: options.scheduleSpeechBatch, settingsStore: options.settingsStore, matchesKey: (data, key) => data === keys[key] || (key === 'f7' && ['\x1b[18;1:2~', '\x1b[18;1:3~'].includes(data)), isKeyRelease: data => data.endsWith(':3~'), isKeyRepeat: data => data.endsWith(':2~') });
  await events.session_start({ type: 'session_start' }, ctx);
  t.after(async () => {
    events.session_shutdown({ type: 'session_shutdown' }, ctx);
    for (const child of children) child.emit('close', null, 'SIGTERM');
    for (const job of speeches) job.close({ ok: false, reason: 'cancelled' });
    if (options.speech) { await options.speech.stop(); await options.speech.whenIdle?.(); }
    await tick();
  });
  const key = data => listener?.(data);
  const record = async (text = 'Domanda vocale') => {
    await shortcuts.f6(ctx); const child = children.at(-1); assert.ok(child);
    child.emit('message', { type: 'ready' }); child.emit('message', { type: 'recording' }); key(keys.f7);
    child.emit('message', { type: 'processing', reason: 'manual' }); child.emit('message', { type: 'result', text }); child.emit('close', 0, null); return child;
  };
  const submitDraft = () => { const text = editor.trim(); key(keys.enter); editor = ''; startRun(text); };
  const edit = async text => { key('x'); editor = text; await tick(); };
  return { events, shortcuts, commands, flags, ctx, children, speeches, submissions, notices, key, record, reply, startRun, submitDraft, edit, widget: () => widget,
    closeSpeech: result => speeches.at(-1).close(result ?? { ok: true, reason: 'completed' }), startUnrelatedSpeech: () => speech.start('unrelated', { onState() {} }), setEditor: text => { editor = text; }, editor: () => editor,
    setSession: value => { session = value; }, setLeaf: value => { leaf = value; }, setIdle: value => { idle = value; }, setPending: value => { pending = value; }, setSpeechBusy: value => { busy = value; }, busy: () => busy };
}

test('ordinary voice final above the single-text bound is spoken once through bounded segments', async t => {
  const f = await fixture(t, { flags: { 'voice-auto-send': 'on' } });
  const text = 'a'.repeat(4097);
  await f.record(); f.reply(text); await tick();
  assert.equal(f.speeches.length, 1, 'eligible long voice final must not be rejected as one oversized text');
  assert.ok(f.speeches[0].segments, 'long ordinary reply must use the existing segmented wire');
  assert.equal(f.speeches[0].segments.join(''), text);
  f.closeSpeech(); await tick(); assert.equal(f.speeches.length, 1);
});

test('edited manual draft admits a long attributed final but never a later typed turn', async t => {
  const f = await fixture(t); await f.record(); await f.edit('Corrected voice question'); f.submitDraft();
  const text = 'a'.repeat(9000); f.reply(text); assert.equal(f.speeches.length, 1);
  f.closeSpeech(); await tick(); assert.equal(f.speeches.length, 2); f.closeSpeech(); await tick();
  assert.equal(f.speeches.flatMap(job => job.segments).join(''), text);
  f.startRun('Unrelated typed input'); f.reply('Typed response', { previous: 2 }); await tick();
  assert.equal(f.speeches.length, 2);
});

test('ordinary single-text boundary is unchanged at 4096 UTF-16 units', async t => {
  const f = await fixture(t, { flags: { 'voice-auto-send': 'on' } });
  const text = 'a'.repeat(4096); await f.record(); f.reply(text);
  assert.equal(f.speeches[0].text, text); assert.equal(f.speeches[0].segments, undefined);
  f.closeSpeech(); await tick();
});

test('long ordinary batches require complete playback acknowledgement and actual close', async t => {
  const f = await fixture(t, { flags: { 'voice-auto-send': 'on' }, manualProgress: true });
  const text = 'a'.repeat(512 * 16 + 1); await f.record(); f.reply(text);
  const first = f.speeches[0]; assert.equal(first.segments.length, 16);
  for (let i = 1; i <= 16; i++) first.progress(i);
  await tick(); assert.equal(f.speeches.length, 1, 'acknowledgements are not child-close proof');
  f.closeSpeech({ ok: true, reason: 'completed', completedSegments: 16 }); await tick();
  assert.equal(f.speeches.length, 2); assert.equal(f.speeches[1].segments.length, 1);
  assert.equal(f.speeches.flatMap(job => job.segments).join(''), text);
  f.speeches[1].progress(1); f.closeSpeech({ ok: true, reason: 'completed', completedSegments: 1 }); await tick();
  assert.equal(globalThis[Symbol.for('pi-voice-bridge.ordinary-playback')], undefined);
  f.events.agent_settled({ type: 'agent_settled', aborted: false }, f.ctx); await tick(); assert.equal(f.speeches.length, 2);
});

for (const action of ['typing', 'escape', 'cancel', 'session', 'branch', 'shutdown', 'F6', 'F6 then escape']) test(`ordinary gap cancellation by ${action} prevents a later batch`, async t => {
  const deferred = [];
  const f = await fixture(t, { flags: { 'voice-auto-send': 'on' }, scheduleSpeechBatch: callback => deferred.push(callback) });
  await f.record(); f.reply('a'.repeat(512 * 16 + 1)); f.closeSpeech(); await tick();
  assert.equal(deferred.length, 1); assert.equal(f.busy(), false);
  assert.ok(globalThis[Symbol.for('pi-voice-bridge.ordinary-playback')], 'logical owner must survive a child-free gap');
  if (action === 'typing') { f.key('x'); f.setEditor('User work'); }
  if (action === 'escape') f.key('\x1b');
  if (action === 'cancel') f.commands.voice('cancel', f.ctx);
  if (action === 'session') f.setSession('different');
  if (action === 'branch') f.setLeaf('different');
  if (action === 'shutdown') await f.events.session_shutdown({}, f.ctx);
  if (action.startsWith('F6')) { f.shortcuts.f6(f.ctx); if (action === 'F6 then escape') f.key('\x1b'); }
  deferred.shift()(); await tick();
  assert.equal(f.speeches.length, 1);
  assert.equal(f.children.length, action === 'F6' ? 2 : 1);
  if (action === 'typing') assert.equal(f.editor(), 'User work');
  assert.equal(globalThis[Symbol.for('pi-voice-bridge.ordinary-playback')], undefined);
});

for (const suffix of ['\ud800', '\x01']) test(`invalid long final suffix ${suffix.charCodeAt(0)} starts no speech`, async t => {
  const f = await fixture(t, { flags: { 'voice-auto-send': 'on' } });
  await f.record(); f.reply('a'.repeat(9000) + suffix); await tick();
  assert.equal(f.speeches.length, 0); assert.ok(f.notices.some(text => /full response remains available/.test(text)));
});

test('ordinary bound admits 65536 units in order and rejects 65537 before starting', async t => {
  const f = await fixture(t, { flags: { 'voice-auto-send': 'on' } });
  const text = 'a'.repeat(65536); await f.record(); f.reply(text);
  for (let i = 0; i < 8; i++) { assert.equal(f.speeches.length, i + 1); f.closeSpeech(); await tick(); }
  assert.equal(f.speeches.flatMap(job => job.segments).join(''), text); assert.equal(f.speeches.length, 8);
  const over = await fixture(t, { flags: { 'voice-auto-send': 'on' } });
  await over.record(); over.reply('a'.repeat(65537)); await tick();
  assert.equal(over.speeches.length, 0); assert.ok(over.notices.some(value => /65536/.test(value)));
});

for (const result of [{ ok: false, reason: 'error', completedSegments: 1 }, { ok: true, reason: 'completed', completedSegments: 16 }]) test(`failed or incomplete long acknowledgement does not retry (${result.ok})`, async t => {
  const f = await fixture(t, { flags: { 'voice-auto-send': 'on' }, manualProgress: true });
  await f.record(); f.reply('a'.repeat(512 * 16 + 1));
  f.speeches[0].onState('speaking'); assert.equal(globalThis[Symbol.for('pi-voice-bridge.ordinary-playback')].cursor, 0);
  f.speeches[0].progress(1); assert.equal(globalThis[Symbol.for('pi-voice-bridge.ordinary-playback')].cursor, 1);
  f.closeSpeech(result); await tick(); f.events.agent_settled({ type: 'agent_settled', aborted: false }, f.ctx); await tick();
  assert.equal(f.speeches.length, 1); assert.ok(f.notices.some(text => /playback failed/.test(text)));
});

test('ordinary owned ticket still blocks capture when busy clears before actual close', async t => {
  const f = await fixture(t, { flags: { 'voice-auto-send': 'on' } });
  await f.record(); f.reply('a'.repeat(9000)); f.setSpeechBusy(false);
  f.shortcuts.f6(f.ctx); await tick(); assert.equal(f.children.length, 1);
  f.closeSpeech({ ok: false, reason: 'cancelled' }); await tick(); assert.equal(f.children.length, 2);
  assert.equal(f.speeches.length, 1);
});

for (const failure of ['stopUnconfirmed', 'stopRejects']) test(`long ordinary ${failure} cannot queue a late capture`, async t => {
  const f = await fixture(t, { flags: { 'voice-auto-send': 'on' }, [failure]: true });
  await f.record(); f.reply('a'.repeat(9000)); f.shortcuts.f6(f.ctx); await tick();
  assert.equal(f.speeches[0].stops, 1); assert.equal(f.children.length, 1);
  assert.ok(globalThis[Symbol.for('pi-voice-bridge.ordinary-playback')]);
  f.closeSpeech({ ok: false, reason: 'cancelled' }); await tick();
  assert.equal(f.children.length, 1); assert.equal(f.speeches.length, 1);
  f.shortcuts.f6(f.ctx); assert.equal(f.children.length, 2, 'a fresh explicit request is allowed after known closure');
});

for (const length of [32, 9000]) test(`ordinary stop is memoized before a synchronous cancellation callback (${length})`, async t => {
  let f, cancelled = false;
  f = await fixture(t, { flags: { 'voice-auto-send': 'on' }, onStopRequested() {
    if (!cancelled) { cancelled = true; f.commands.voice('cancel', f.ctx); }
  } });
  await f.record(); f.reply('a'.repeat(length)); f.shortcuts.f6(f.ctx); await tick();
  assert.equal(cancelled, true, 'the synchronous callback must actually run');
  assert.equal(f.speeches[0].stops, 1);
  f.closeSpeech({ ok: false, reason: 'cancelled' }); await tick(); assert.equal(f.children.length, 1);
});

test('invalid ordinary progress cannot acknowledge or start another batch', async t => {
  const f = await fixture(t, { flags: { 'voice-auto-send': 'on' }, manualProgress: true });
  await f.record(); f.reply('a'.repeat(9000)); f.speeches[0].progress(2); await tick();
  assert.equal(globalThis[Symbol.for('pi-voice-bridge.ordinary-playback')].cursor, 0);
  assert.equal(f.speeches[0].stops, 1); assert.equal(f.speeches.length, 1);
  f.closeSpeech({ ok: false, reason: 'cancelled', completedSegments: 0 }); await tick();
  assert.equal(f.speeches.length, 1); assert.ok(f.notices.some(value => /Invalid speech acknowledgement/.test(value)));
});

for (const gap of [false, true]) test(`replacement extension respects old logical ownership (gap ${gap})`, async t => {
  const deferred = [];
  const old = await fixture(t, { flags: { 'voice-auto-send': 'on' }, scheduleSpeechBatch: callback => deferred.push(callback) });
  await old.record(); old.reply('a'.repeat(9000));
  if (gap) { old.closeSpeech(); await tick(); assert.equal(deferred.length, 1); }
  const replacement = await fixture(t);
  replacement.shortcuts.f6(replacement.ctx); await tick();
  if (!gap) {
    assert.equal(replacement.children.length, 0); assert.equal(old.speeches[0].stops, 1);
    old.closeSpeech({ ok: false, reason: 'cancelled' }); await tick();
  }
  assert.equal(replacement.children.length, 1);
  for (const callback of deferred) callback(); await tick();
  assert.equal(old.speeches.length, 1); assert.equal(globalThis[Symbol.for('pi-voice-bridge.ordinary-playback')], undefined);
});

test('an old stop cannot clear replacement logical ownership or start capture later', async t => {
  const f = await fixture(t, { flags: { 'voice-auto-send': 'on' } });
  await f.record(); f.reply('a'.repeat(9000)); f.shortcuts.f6(f.ctx);
  const key = Symbol.for('pi-voice-bridge.ordinary-playback'), replacement = { version: 99 };
  globalThis[key] = replacement;
  try {
    f.closeSpeech({ ok: false, reason: 'cancelled' }); await tick();
    assert.equal(f.children.length, 1); assert.equal(globalThis[key], replacement);
  } finally { if (globalThis[key] === replacement) delete globalThis[key]; }
  await tick(); assert.equal(f.children.length, 1, 'clearing the fixture sentinel must not revive the old request');
});

test('an unknown logical owner is never cleared to allow capture', async t => {
  const f = await fixture(t); const key = Symbol.for('pi-voice-bridge.ordinary-playback');
  const sentinel = { version: 99 }; assert.equal(globalThis[key], undefined); globalThis[key] = sentinel;
  try {
    f.shortcuts.f6(f.ctx); await tick(); f.commands.voice('cancel', f.ctx); await tick();
    assert.equal(f.children.length, 0); assert.equal(globalThis[key], sentinel);
  } finally { if (globalThis[key] === sentinel) delete globalThis[key]; }
});

test('settings temporarily parks the next owned batch and resumes it once after closing', async t => {
  const f = await fixture(t, { flags: { 'voice-auto-send': 'on' }, settingsStore: { file: '(memory)', read: () => ({}), update: () => assert.fail('Cancel must not save') } });
  let release; f.ctx.ui.select = () => new Promise(resolve => { release = resolve; });
  await f.record(); f.reply('a'.repeat(9000)); const dialog = f.commands['voice-settings']('', f.ctx); await tick();
  f.closeSpeech(); await tick(); assert.equal(f.speeches.length, 1); assert.equal(f.busy(), false);
  assert.ok(globalThis[Symbol.for('pi-voice-bridge.ordinary-playback')]);
  f.shortcuts.f6(f.ctx); assert.equal(f.children.length, 1);
  release('Cancel'); await dialog; await tick(); assert.equal(f.speeches.length, 2);
  f.closeSpeech(); await tick(); assert.equal(globalThis[Symbol.for('pi-voice-bridge.ordinary-playback')], undefined);
});

test('a child-free logical owner still blocks setup and diagnostics', async t => {
  const deferred = [];
  const f = await fixture(t, { flags: { 'voice-auto-send': 'on' }, scheduleSpeechBatch: callback => deferred.push(callback), settingsStore: { file: '(memory)', read: () => ({}), update: () => assert.fail('No save expected') } });
  let dialogs = 0; f.ctx.ui.select = async () => { dialogs++; return undefined; };
  await f.record(); f.reply('a'.repeat(9000)); f.closeSpeech(); await tick();
  await f.commands['voice-bridge']('config', f.ctx); await f.commands['voice-bridge']('doctor', f.ctx);
  assert.equal(dialogs, 0); assert.ok(f.notices.some(value => /Finish active work/.test(value)));
  deferred.shift()(); await tick(); f.closeSpeech(); await tick();
});

test('closing settings starts an attributed ordinary reply queued while the dialog was open', async t => {
  const f = await fixture(t, { flags: { 'voice-auto-send': 'on' }, settingsStore: { file: '(memory)', read: () => ({}), update: () => assert.fail('Cancel must not save') } });
  let release; f.ctx.ui.select = () => new Promise(resolve => { release = resolve; });
  await f.record();
  const dialog = f.commands['voice-settings']('', f.ctx); await tick();
  f.reply('Attributed ordinary final'); assert.equal(f.speeches.length, 0);
  release('Cancel'); await dialog; await tick();
  assert.equal(f.speeches.length, 1); assert.equal(f.speeches[0].text, 'Attributed ordinary final');
  f.closeSpeech(); await tick();
  f.startRun('unrelated typed turn'); f.reply('Typed final', { previous: 1 });
  assert.equal(f.speeches.length, 1, 'settings release must not broaden speech admission');
});

test('automatic voice send reads only the settled final answer using local speech dependency', async t => {
  const f = await fixture(t, { flags: { 'voice-auto-send': 'on' } });
  assert.equal(f.flags['voice-tts']?.default, 'on'); assert.equal(f.flags['voice-tts']?.type, 'string');
  const child = await f.record(); assert.notEqual(child.killed, true);
  assert.equal(f.submissions.length, 1); assert.equal(f.speeches.length, 0);
  f.reply(); assert.equal(f.speeches.length, 1); assert.equal(f.speeches[0].text, 'Risposta finale con file JSON e \\.');
  assert.match(f.widget()[0], /configured backend/);
  f.speeches[0].onState('speaking'); assert.match(f.widget()[0], /Reading/);
  f.closeSpeech(); await tick(); assert.equal(f.widget(), undefined);
});

test('reviewed voice draft preserves known corrections, has visible origin and reads after Enter', async t => {
  const f = await fixture(t); await f.record();
  assert.deepEqual(f.submissions, []); assert.match(f.widget()[0], /Voice draft/);
  await f.edit('Domanda vocale corretta\ncon seconda riga');
  assert.match(f.widget()[0], /Voice draft/);
  f.submitDraft(); f.reply('Testo **visibile** invariato.');
  assert.equal(f.speeches.length, 1); assert.equal(f.speeches[0].text, 'Testo **visibile** invariato.');
});

test('batched editor packets retain corrections before the next microtask or Enter', async t => {
  const f = await fixture(t); await f.record();
  f.key('x'); f.setEditor('Domanda vocale x');
  f.key('y'); f.setEditor('Domanda vocale xy');
  f.submitDraft(); f.reply('Risposta alla bozza corretta');
  assert.equal(f.speeches.length, 1);
});

test('recognizable F7 repeats and releases cannot cancel a pending F6 listen request', async t => {
  const f = await fixture(t, { flags: { 'voice-auto-send': 'on' } }); await f.record(); f.reply(); await f.shortcuts.f6(f.ctx);
  f.key('\x1b[18;1:2~'); f.key('\x1b[18;1:3~');
  f.closeSpeech({ ok: false, reason: 'cancelled' }); await tick(); assert.equal(f.children.length, 2);
});

for (const scenario of ['typed', 'cleared', 'replaced', 'escape']) test(`ordinary input has no voice provenance after ${scenario}`, async t => {
  const f = await fixture(t);
  if (scenario !== 'typed') await f.record();
  if (scenario === 'cleared') { await f.edit(''); await f.edit('Messaggio digitato'); }
  if (scenario === 'replaced') f.setEditor('Messaggio sostituito da altra estensione');
  if (scenario === 'escape') { const previous = f.editor(); f.key('\x1b'); assert.equal(f.editor(), previous, 'Esc drops voice origin, not user text'); }
  if (scenario === 'typed') f.setEditor('Messaggio digitato');
  f.submitDraft(); f.reply(); assert.equal(f.speeches.length, 0);
});

for (const scenario of ['aborted', 'error', 'custom', 'branch']) test(`voice reply is not spoken after ${scenario}`, async t => {
  const f = await fixture(t, { flags: { 'voice-auto-send': 'on' } }); await f.record();
  if (scenario === 'custom') f.events.before_agent_start({ type: 'before_agent_start', messageType: 'custom', message: {} }, f.ctx);
  if (scenario === 'branch') f.events.session_before_tree({ type: 'session_before_tree' }, f.ctx);
  f.reply('Non leggere', { aborted: scenario === 'aborted', stopReason: scenario === 'error' ? 'error' : 'stop' });
  assert.equal(f.speeches.length, 0);
});

test('F6 stops ordinary speech with reader enabled and waits for close', async t => {
  const f = await fixture(t, { flags: { 'voice-auto-send': 'on', 'voice-orchestrator-reader': 'on' } });
  await f.record(); f.reply();
  await f.shortcuts.f6(f.ctx);
  assert.equal(f.speeches[0].stops, 1); assert.equal(f.children.length, 1);
  f.closeSpeech({ ok: false, reason: 'cancelled' }); await tick();
  assert.equal(f.children.length, 2);
});

test('reader eligibility cannot prevent interruption of actual ordinary playback', async t => {
  const options = { persona: 'other', flags: { 'voice-auto-send': 'on', 'voice-orchestrator-reader': 'on' } };
  const f = await fixture(t, options); await f.record(); f.reply();
  options.persona = 'orchestrator';
  f.key('x');
  assert.equal(f.speeches[0].stops, 1, 'actual ordinary owner must be interrupted even when reader becomes eligible');
  f.closeSpeech({ ok: false, reason: 'cancelled' }); await tick();
  assert.equal(f.children.length, 1);
});

test('F6 stops speech and waits for actual close before starting the next capture', async t => {
  const f = await fixture(t, { flags: { 'voice-auto-send': 'on' } }); await f.record(); f.reply();
  await f.shortcuts.f6(f.ctx);
  assert.equal(f.speeches[0].stops, 1); assert.equal(f.children.length, 1); assert.match(f.widget()[0], /Playback stop/);
  f.closeSpeech({ ok: false, reason: 'cancelled' }); await tick();
  assert.equal(f.children.length, 2); assert.match(f.widget()[0], /^Preparing speech backend/, 'old playback close must not erase new capture status');
});

for (const scenario of ['escape', 'f7', 'typing', 'navigation']) test(`pending listen does not start late after ${scenario}`, async t => {
  const f = await fixture(t, { flags: { 'voice-auto-send': 'on' } }); await f.record(); f.reply(); await f.shortcuts.f6(f.ctx);
  if (scenario === 'escape') f.key('\x1b');
  if (scenario === 'f7') f.key('\x1b[18~');
  if (scenario === 'typing') { f.key('x'); f.setEditor('mio testo'); }
  if (scenario === 'navigation') f.events.session_before_switch({}, f.ctx);
  f.closeSpeech({ ok: false, reason: 'cancelled' }); await tick();
  assert.equal(f.children.length, 1);
  assert.equal(f.speeches[0].stops, 1, 'cancellation must not stop the same player twice');
  if (scenario === 'typing') assert.equal(f.editor(), 'mio testo');
});

test('unconfirmed audio stop blocks capture even when close arrives later', async t => {
  const f = await fixture(t, { flags: { 'voice-auto-send': 'on' }, stopUnconfirmed: true }); await f.record(); f.reply(); await f.shortcuts.f6(f.ctx); await tick();
  assert.equal(f.children.length, 1); assert.equal(f.busy(), true); assert.ok(f.notices.some(text => /not confirmed/.test(text)));
  f.closeSpeech({ ok: false, reason: 'cancelled' }); await tick(); assert.equal(f.children.length, 1);
});

for (const reader of ['off', 'on']) test(`local F6 waits for confirmed shared speech close without a local playback owner (reader ${reader})`, async t => {
  const foreign = {};
  const f = await fixture(t, { foreignSpeech: foreign, flags: { 'voice-orchestrator-reader': reader } });
  f.shortcuts.f6(f.ctx); assert.equal(f.children.length, 0);
  foreign.close(); await tick();
  assert.equal(f.children.length, 1, 'confirmed shared closure must allow the still-fresh local request');
});

for (const reader of ['off', 'on']) {
  const flags = { 'voice-auto-send': 'on', 'voice-orchestrator-reader': reader };
  test(`ordinary rejected stop blocks capture after close (reader ${reader})`, async t => {
    const f = await fixture(t, { flags, stopRejects: true });
    await f.record(); f.reply(); await f.shortcuts.f6(f.ctx); await tick();
    assert.equal(f.speeches[0].stops, 1); assert.equal(f.children.length, 1);
    f.closeSpeech({ ok: false, reason: 'cancelled' }); await tick();
    assert.equal(f.children.length, 1);
  });
  test(`repeated F6 shares ordinary stop (reader ${reader})`, async t => {
    const f = await fixture(t, { flags });
    await f.record(); f.reply(); await f.shortcuts.f6(f.ctx); await f.shortcuts.f6(f.ctx);
    assert.equal(f.speeches[0].stops, 1); assert.equal(f.children.length, 1);
    f.closeSpeech({ ok: false, reason: 'cancelled' }); await tick();
    assert.equal(f.children.length, 2);
  });
  test(`F6 without player captures normally (reader ${reader})`, async t => {
    const f = await fixture(t, { flags }); await f.shortcuts.f6(f.ctx);
    assert.equal(f.children.length, 1); assert.equal(f.speeches.length, 0);
  });
  for (const scenario of ['input', 'escape', 'f7', 'session']) test(`pending ordinary stop cancelled by ${scenario} (reader ${reader})`, async t => {
    const f = await fixture(t, { flags }); await f.record(); f.reply(); await f.shortcuts.f6(f.ctx);
    if (scenario === 'input') f.events.input({ type: 'input', text: 'typed', source: 'interactive' }, f.ctx);
    if (scenario === 'escape') f.key('\x1b');
    if (scenario === 'f7') f.key('\x1b[18~');
    if (scenario === 'session') f.events.session_before_switch({}, f.ctx);
    f.closeSpeech({ ok: false, reason: 'cancelled' }); await tick();
    assert.equal(f.children.length, 1); assert.equal(f.speeches[0].stops, 1);
  });
  test(`old ordinary stop cannot capture while replacement is busy or after it closes (reader ${reader})`, async t => {
    const f = await fixture(t, { flags, deferStopResolution: true });
    await f.record(); f.reply(); await f.shortcuts.f6(f.ctx);
    const old = f.speeches[0]; old.close({ ok: false, reason: 'cancelled' }); await tick();
    // Model another client acquiring the shared speech dependency after the old close,
    // independently of the extension's ordinary reply ownership.
    const replacement = f.startUnrelatedSpeech();
    old.resolveStop(true); await tick();
    assert.equal(f.children.length, 1, 'a different busy ticket must prevent capture');
    replacement.close({ ok: true, reason: 'completed' }); await tick();
    assert.equal(f.children.length, 1, 'replacement close must not revive the old request');
    assert.equal(old.stops, 1);
  });
}

test('Esc interrupts playback and a typed next response is never spoken', async t => {
  const f = await fixture(t, { flags: { 'voice-auto-send': 'on' } }); await f.record(); f.reply();
  f.key('\x1b'); assert.equal(f.speeches[0].stops, 1);
  f.closeSpeech({ ok: false, reason: 'cancelled' }); await tick();
  f.startRun('typed'); f.reply('Risposta digitata', { previous: 1 }); assert.equal(f.speeches.length, 1);
});

test('TTS can be disabled without changing draft or automatic submission behavior', async t => {
  const f = await fixture(t, { flags: { 'voice-auto-send': 'on', 'voice-tts': 'off' } }); await f.record(); f.reply();
  assert.equal(f.submissions.length, 1); assert.equal(f.speeches.length, 0);
});

test('invalid TTS setting disables voice instead of silently enabling playback', async t => {
  const f = await fixture(t, { flags: { 'voice-tts': 'false' } }); await f.shortcuts.f6(f.ctx);
  assert.equal(f.children.length, 0); assert.equal(f.speeches.length, 0); assert.ok(f.notices.some(text => /^Voice disabled/.test(text)));
});

test('TTS startup and runtime errors preserve response text and do not retry', async t => {
  const f = await fixture(t, { flags: { 'voice-auto-send': 'on' }, speechThrows: true }); await f.record(); f.reply();
  assert.equal(f.speeches.length, 0); assert.ok(f.notices.some(text => /Speech playback/.test(text))); assert.equal(f.widget(), undefined);
  const g = await fixture(t, { flags: { 'voice-auto-send': 'on' } }); await g.record(); g.reply(); g.closeSpeech({ ok: false, reason: 'error' }); await tick();
  assert.equal(g.speeches.length, 1); assert.ok(g.notices.some(text => /Speech playback/.test(text))); assert.equal(g.widget(), undefined);
});
