const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const tick = () => new Promise(resolve => setImmediate(resolve));

// Model Pi's widget replacement/disposal contract, not the implementation's state.
async function fixture(t, options = {}) {
  const { install } = await import('../voice-review.ts');
  const events = {}, shortcuts = {}, commands = {}, flags = {}, widgets = new Map(), intervals = new Set(), children = [], speeches = [], branch = [];
  let editor = '', listener, renders = 0, busy = false;
  const theme = { fg: (_token, text) => text };
  const ctx = { mode: options.mode ?? 'tui', hasUI: options.hasUI ?? true, isIdle: () => true, hasPendingMessages: () => false,
    sessionManager: { getSessionId: () => 'activity-session', getLeafId: () => branch.at(-1)?.id ?? 'root', getBranch: () => branch },
    ui: { theme, getEditorText: () => editor, setEditorText: text => { editor = text; }, notify() {}, setStatus() {},
      onTerminalInput: fn => { listener = fn; return () => { listener = undefined; }; },
      setWidget(key, content) {
        widgets.get(key)?.dispose?.();
        if (content === undefined) { widgets.delete(key); return; }
        widgets.set(key, typeof content === 'function' ? content({ requestRender: () => { renders++; } }, theme) : content);
        if (typeof content === 'function' && options.widgetThrowsAfterMount) throw Error('UI mount failed');
      } } };
  const play = (content, callbacks, segmented = false) => {
    busy = true;
    let jobResolve;
    const job = { callbacks, content, closed: new Promise(resolve => { jobResolve = resolve; }) };
    job.close = (result = { ok: true, reason: 'completed', ...(segmented ? { completedSegments: 0 } : {}) }) => { busy = false; jobResolve(result); };
    job.stop = async () => { job.close({ ok: false, reason: 'cancelled', completedSegments: 0 }); return true; };
    job.finish = () => {
      if (segmented) for (let n = 1; n <= content.length; n++) callbacks.onProgress(n);
      job.close({ ok: true, reason: 'completed', ...(segmented ? { completedSegments: content.length } : {}) });
    };
    speeches.push(job); return job;
  };
  const speech = { busy: () => busy, whenIdle: () => speeches.at(-1)?.closed ?? Promise.resolve(),
    start: (text, callbacks) => play(text, callbacks), startSegments: (segments, callbacks) => play(segments, callbacks, true),
    stop: async () => speeches.at(-1)?.stop() ?? true };
  // Avoid relying on real time, audio devices or an installed host in this suite.
  const timers = { setInterval(fn) { const timer = { fn }; intervals.add(timer); return timer; }, clearInterval(timer) { intervals.delete(timer); } };
  const pi = { events: { emit(name, query) {
      if (options.reader && name === 'pi-persona:memory-owner:v1') query.respond({ version: 1, provider: 'pi-persona', sessionId: query.sessionId, persona: 'orchestrator', ready: true });
    }, on: () => () => {} },
    registerFlag: (name, spec) => { flags[name] = spec; }, getFlag: name => name === 'voice-auto-send' || (options.reader && name === 'voice-orchestrator-reader') ? 'on' : flags[name]?.default,
    registerShortcut: (key, spec) => { shortcuts[key] = spec.handler; }, registerCommand: (name, spec) => { commands[name] = spec.handler; },
    on: (name, fn) => { events[name] = fn; },
    sendUserMessage(text) {
      events.input({ type: 'input', source: 'extension', text }, ctx);
      events.before_agent_start({ type: 'before_agent_start', messageType: 'user', prompt: text }, ctx);
      events.agent_start({ type: 'agent_start' }, ctx);
      events.message_start({ type: 'message_start', message: { role: 'user', content: [{ type: 'text', text }], timestamp: 1 } }, ctx);
    } };
  const spawn = () => {
    const child = new EventEmitter(); child.connected = true; child.send = () => {}; child.kill = () => true; children.push(child); return child;
  };
  install(pi, { spawn, speech, truncateToWidth: (text, width) => Array.from(text).slice(0, width).join(''), activityTimers: timers });
  await events.session_start({}, ctx);
  t.after(async () => {
    await events.session_shutdown({}, ctx);
    for (const child of children) child.emit('close', 1, null);
    for (const job of speeches) job.close();
    await tick();
    assert.equal(intervals.size, 0, 'shutdown must not leave animation timers');
  });
  const line = (key = 'voice-review') => { const content = widgets.get(key); return Array.isArray(content) ? content[0] : content?.render(160)[0]; };
  const animate = () => { for (const timer of [...intervals]) timer.fn(); };
  return { ctx, events, shortcuts, commands, children, speeches, intervals, line, animate, renders: () => renders,
    key: data => listener?.(data), editor: () => editor,
    finishCapture(child) {
      listener?.('\x1b[18~'); child.emit('message', { type: 'processing', reason: 'manual' });
      child.emit('message', { type: 'result', text: 'Voice question' }); child.emit('close', 0, null);
    },
    readerFinal(text) {
      const message = { role: 'assistant', timestamp: 2, stopReason: 'stop', content: [{ type: 'text', text }] };
      branch.push({ type: 'message', id: 'reader-final', message });
      events.agent_end({ type: 'agent_end', messages: [message] }, ctx);
      events.agent_settled({ type: 'agent_settled', aborted: false }, ctx);
    },
    reply() {
      events.agent_end({ type: 'agent_end', messages: [{ role: 'user', content: [{ type: 'text', text: 'Voice question' }], timestamp: 1 },
        { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'The exact final reply.' }] }] }, ctx);
      events.agent_settled({ type: 'agent_settled', aborted: false }, ctx);
    } };
}

test('native capture activity follows acknowledgements and preserves cancellation closure feedback', async t => {
  const f = await fixture(t);
  assert.equal(f.intervals.size, 0, 'loading the extension starts no animation');
  assert.equal(f.line(), undefined);
  await f.shortcuts.f6(f.ctx); const child = f.children[0];
  assert.match(f.line(), /Preparing speech backend/);
  assert.doesNotMatch(f.line(), /Listening/);
  assert.equal(f.intervals.size, 1, 'preparation is animated only after an operation starts');
  child.emit('message', { type: 'ready' });
  assert.match(f.line(), /Opening microphone/); assert.doesNotMatch(f.line(), /Listening/);
  child.emit('message', { type: 'recording' });
  const listening = f.line(); assert.match(listening, /Listening.*F7 finishes.*Esc cancels/);
  f.animate(); assert.notEqual(f.line(), listening, 'the listening wave must move');
  assert.equal(f.intervals.size, 1, 'phase changes replace rather than accumulate timers');
  f.key('\x1b[18~');
  assert.match(f.line(), /Stop requested/); assert.equal(f.intervals.size, 0, 'stop requests must not keep showing a listening wave');
  child.emit('message', { type: 'processing', reason: 'manual' });
  const processing = f.line(); assert.match(processing, /Transcribing/); assert.equal(f.intervals.size, 1);
  f.animate(); assert.notEqual(f.line(), processing);
  f.key('\x1b');
  assert.match(f.line(), /Cancellation requested.*waiting/); assert.equal(f.intervals.size, 0);
  child.emit('message', { type: 'recording' }); f.animate();
  assert.match(f.line(), /Cancellation requested/, 'late ACK cannot restore animation');
  child.emit('close', 1, null); assert.equal(f.line(), undefined); assert.equal(f.editor(), '');
});

test('ordinary reply pulses only after speaking, then clears and ignores stale callbacks', async t => {
  const f = await fixture(t);
  await f.shortcuts.f6(f.ctx); const child = f.children[0];
  child.emit('message', { type: 'ready' }); child.emit('message', { type: 'recording' }); f.finishCapture(child);
  f.reply(); assert.equal(f.speeches.length, 1);
  const job = f.speeches[0];
  assert.match(f.line(), /Preparing speech with configured backend/); assert.doesNotMatch(f.line(), /Reading response/);
  job.callbacks.onState('speaking');
  const speaking = f.line(); assert.match(speaking, /Reading response.*Esc stops/);
  f.animate(); assert.notEqual(f.line(), speaking); assert.ok(f.renders() > 0);
  job.close(); await tick(); assert.equal(f.line(), undefined); assert.equal(f.intervals.size, 0);
  await f.shortcuts.f6(f.ctx); const preparing = f.line();
  job.callbacks.onState('speaking'); assert.equal(f.line(), preparing, 'old speech cannot replace a new capture widget');
  await f.events.session_shutdown({}, f.ctx); assert.equal(f.intervals.size, 0); assert.equal(f.line(), undefined);
  const paints = f.renders(); f.animate(); assert.equal(f.renders(), paints);
});

test('widget mount failure cannot leak animation timers or block capture cancellation', async t => {
  const f = await fixture(t, { widgetThrowsAfterMount: true });
  await f.shortcuts.f6(f.ctx); const child = f.children[0];
  assert.ok(child); assert.equal(f.intervals.size, 0);
  child.emit('message', { type: 'ready' }); child.emit('message', { type: 'recording' });
  assert.equal(f.intervals.size, 0, 'a factory mounted before a throwing UI call must be disposed');
  f.key('\x1b'); assert.match(f.line(), /Cancellation requested/);
  child.emit('close', 1, null); assert.equal(f.line(), undefined); assert.equal(f.intervals.size, 0);
});

test('session replacement disposes old activity and does not start listening late', async t => {
  const f = await fixture(t);
  await f.shortcuts.f6(f.ctx); const child = f.children[0];
  child.emit('message', { type: 'ready' }); child.emit('message', { type: 'recording' });
  assert.equal(f.intervals.size, 1);
  await f.events.session_start({}, f.ctx); assert.equal(f.intervals.size, 0);
  child.emit('message', { type: 'recording' }); assert.doesNotMatch(f.line() ?? '', /Listening/);
  child.emit('close', 1, null);
  await f.shortcuts.f6(f.ctx); assert.equal(f.children.length, 2); assert.equal(f.intervals.size, 1);
});

test('optional reader uses native speech activity without changing queue or pause semantics', async t => {
  const f = await fixture(t, { reader: true });
  f.readerFinal('Reader content stays unchanged.'); assert.equal(f.speeches.length, 1);
  assert.match(f.line('voice-reader'), /Preparing speech/); assert.equal(f.intervals.size, 1);
  const first = f.speeches[0]; first.callbacks.onState('speaking');
  const speaking = f.line('voice-reader'); assert.match(speaking, /Reading response.*Esc pauses/);
  f.animate(); assert.notEqual(f.line('voice-reader'), speaking);
  f.key('\x1b'); assert.equal(f.intervals.size, 0, 'pausing stops the pulse before audio close');
  assert.match(f.line('voice-reader'), /waiting for audio to close/);
  await tick(); assert.equal(f.line('voice-reader'), undefined);
  await f.commands.voice('resume', f.ctx); assert.equal(f.speeches.length, 2);
  const preparing = f.line('voice-reader'); first.callbacks.onState('speaking');
  assert.equal(f.line('voice-reader'), preparing, 'stale reader ticket cannot restore speaking');
  assert.deepEqual(f.speeches[1].content, ['Reader content stays unchanged.']);
  f.speeches[1].finish(); await tick(); assert.equal(f.intervals.size, 0); assert.equal(f.line('voice-reader'), undefined);
});

for (const mode of ['print', 'json', 'rpc']) test(`no custom activity component or timer outside TUI (${mode})`, async t => {
  const f = await fixture(t, { mode, hasUI: mode === 'rpc' });
  await f.shortcuts.f6(f.ctx);
  assert.equal(f.children.length, 0); assert.equal(f.intervals.size, 0); assert.equal(f.line(), undefined);
});
