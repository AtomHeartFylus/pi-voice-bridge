const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const tick = () => new Promise(resolve => setImmediate(resolve));

async function fixture(t, overrides = {}) {
  const { install } = await import('../../voice-review.ts');
  const events = {}, shortcuts = {}, flags = {}, children = [], speeches = [], submissions = [], notices = [], segmentedAttempts = [], singleAttempts = [];
    let receiverStarts = 0;
  let session = 'voice-session', editor = '', idle = true, pending = false, listener, receiver, widget, speechBusy = !!overrides.foreignAudio, seq = 1, currentRun, settling = false;
  let releaseForeign;
  const foreignClosed = new Promise(resolve => { releaseForeign = () => { speechBusy = false; resolve(); }; });
  let branch = [{ id: 'root', type: 'message', message: { role: 'user', content: 'previous question', timestamp: 1 } }];
  const leaf = () => branch.at(-1)?.id ?? null;
  const ctx = { mode: 'tui', hasUI: true, isIdle: () => idle, hasPendingMessages: () => pending,
    sessionManager: { getSessionId: () => session, getLeafId: leaf, getBranch: () => branch.slice() },
    ui: { getEditorText: () => editor, setEditorText: text => { editor = text; }, setWidget: (_key, value) => { widget = value; }, setStatus() {},
      notify: text => notices.push(text), onTerminalInput: fn => { listener = fn; return () => { listener = undefined; }; } } };
  const eventCtx = () => ({ ...ctx, ui: { ...ctx.ui } });
  const append = message => {
    events.message_start?.({ type: 'message_start', message }, eventCtx());
    events.message_end?.({ type: 'message_end', message }, eventCtx());
    const base = { id: `entry-${++seq}`, timestamp: new Date(100000 + seq).toISOString() };
    branch.push(message.role === 'custom'
      ? { ...base, type: 'custom_message', customType: message.customType, content: message.content, display: message.display, details: structuredClone(message.details) }
      : { ...base, type: 'message', message });
    currentRun.push(message);
  };
  const start = (messageType, message) => {
    idle = false; currentRun = [];
    if (messageType === 'custom') branch.push({ id: `state-${++seq}`, type: 'custom', customType: 'extension-state', data: { tasks: [] } });
    events.before_agent_start({ type: 'before_agent_start', messageType, ...(messageType === 'custom' ? { message } : { prompt: message }) }, eventCtx());
    events.agent_start({ type: 'agent_start' }, eventCtx());
    append({ role: 'system', content: 'native tool declarations', timestamp: ++seq });
    append(messageType === 'custom' ? message : { role: 'user', content: [{ type: 'text', text: message }], timestamp: ++seq });
    if (messageType === 'custom') {
      append({ role: 'custom', customType: 'extension-context', display: false, content: '[context]', timestamp: ++seq });
      branch.push({ id: `tool-state-${++seq}`, type: 'custom', customType: 'extension-state', data: { tasks: ['updated'] } });
    }
  };
  const startVoice = text => { events.input({ type: 'input', source: 'extension', text }, ctx); start('user', text); };
  const delayed = [];
  const pi = {
    registerFlag: (name, spec) => { flags[name] = spec; },
    getFlag: name => Object.hasOwn(overrides, name) ? overrides[name] : ({ 'voice-control': 'on', 'voice-auto-send': 'on' })[name] ?? flags[name]?.default,
    on: (name, fn) => { events[name] = fn; }, registerShortcut: (name, spec) => { shortcuts[name] = spec.handler; }, registerCommand() {},
    sendUserMessage: (text, options) => {
      submissions.push({ text, options });
      if (overrides.submissionThrows) throw new Error('fixture submission failed');
      if (settling || overrides.deferSubmission) delayed.push(text); else startVoice(text);
    },
  };
  const speech = {
    busy: () => speechBusy,
    whenIdle: () => speeches.at(-1)?.closed ?? foreignClosed,
    start: (text, options) => {
      singleAttempts.push(text);
      if (typeof text !== 'string' || !text.trim() || text.length > 4096 || !text.isWellFormed() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/u.test(text)) throw Error('invalid single-text speech request');
      assert.equal(speechBusy, false); assert.ok(!children.some(child => child.recording && !child.closed), 'no speech into an owned microphone');
      speechBusy = true;
      const job = { text, stops: 0, state: options.onState, isClosed: false };
      job.closed = new Promise(resolve => { job.close = (result = { ok: true }) => {
        if (job.isClosed) return;
        job.isClosed = true; speechBusy = false; job.resolveStop?.(true); resolve(result);
      }; });
      speeches.push(job); return job;
    },
    // Segmented wire: at most 16 nonempty segments of at most 512 UTF-16 units.
    // Progress acknowledges playback; the separate closed promise models actual child closure.
    startSegments: (segments, options) => {
      segmentedAttempts.push(segments);
      assert.ok(Array.isArray(segments) && segments.length >= 1 && segments.length <= 16);
      assert.ok(segments.every(text => typeof text === 'string' && text.trim() && text.length <= 512 && text.isWellFormed()));
      assert.equal(speechBusy, false, 'speech children must not overlap');
      assert.ok(!children.some(child => child.recording && !child.closed));
      speechBusy = true;
      const job = { segments: [...segments], stops: 0, state: options.onState, acknowledged: 0, isClosed: false };
      job.progress = count => { job.acknowledged = count; options.onProgress?.(count); };
      job.closed = new Promise(resolve => { job.close = () => {
        if (job.isClosed) return;
        job.isClosed = true; speechBusy = false; job.resolveStop?.(true);
        resolve({ ok: true, reason: 'completed', completedSegments: job.acknowledged });
      }; });
      speeches.push(job); return job;
    },
    stop: () => { if (!speechBusy) return Promise.resolve(true); const job = speeches.at(-1); if (!job) return foreignClosed.then(() => true); job.stops++; return new Promise(resolve => { job.resolveStop = resolve; }); },
  };
  install(pi, { speech, onTiming: overrides.onTiming, timingNow: overrides.timingNow, scheduleSpeechBatch: overrides.scheduleSpeechBatch, createControlReceiver: async options => { receiverStarts++; receiver = options; if (overrides.receiverStartup) await overrides.receiverStartup; return { close: async () => { if (overrides.unconfirmedClose) throw new Error('close unconfirmed'); } }; }, spawn: () => {
    const child = new EventEmitter(); child.connected = true; child.sent = []; child.send = message => { child.sent.push(message); }; child.kill = () => { child.killed = true; return true; };
    child.once('close', () => { child.closed = true; child.recording = false; }); children.push(child); return child;
  } });
  events.session_start({ type: 'session_start' }, ctx); await tick();
  const key = data => listener?.(data);
  const record = () => { shortcuts.f6(ctx); const child = children.at(-1); assert.ok(child); child.emit('message', { type: 'ready' }); child.recording = true; child.emit('message', { type: 'recording' }); return child; };
  // An arbitrary extension-injected custom-message run. `exocomLike` carries historical private-stack metadata that
  // must have NO special meaning on plain Pi.
  const customRun = (custom = {}) => start('custom', { role: 'custom', customType: 'extension-note', content: 'Extension data, never speak this', display: true, timestamp: ++seq, details: { note: 'x' }, ...custom });
  const exocomLike = (custom = {}) => customRun({ customType: 'exocom_received', details: { communication: { plane: 'exocom', messages: [{ text: 'Peer report' }] } }, ...custom });
  const result = (child, text = 'La mia domanda vocale') => { key('\x1b[18~'); child.recording = false; child.emit('message', { type: 'processing', reason: 'manual' }); child.emit('message', { type: 'result', text }); child.emit('close', 0, null); };
  const end = (text = 'Update for the current session', options = {}) => {
    const last = { role: 'assistant', stopReason: options.stopReason ?? 'stop', content: [{ type: 'thinking', thinking: 'private thought' }, { type: 'text', text }] };
    append(last); const messages = currentRun.slice(); const copy = structuredClone(messages);
    events.agent_end({ type: 'agent_end', messages }, eventCtx()); assert.deepEqual(messages, copy);
    idle = true; settling = true; events.agent_settled({ type: 'agent_settled', aborted: options.aborted ?? false }, eventCtx()); settling = false;
    if (!overrides.deferSubmission) for (const value of delayed.splice(0)) startVoice(value);
  };
  const remote = action => receiver.onCommand(action, { signal: new AbortController().signal, deadline: performance.now() + 30000 });
  t.after(async () => { await events.session_shutdown({ type: 'session_shutdown' }, ctx); for (const child of children) if (!child.closed) child.emit('close', null, 'SIGTERM'); for (const job of speeches) job.close(); await tick(); });
  return { ctx, events, children, speeches, segmentedAttempts, singleAttempts, submissions, notices, shortcuts, key, record, customRun, exocomLike, result, end, remote,
    widget: () => widget, editor: () => editor, setEditor: value => { editor = value; },
    moveBranch: () => { branch = [{ id: 'foreign', type: 'message', message: { role: 'user', content: 'other branch', timestamp: 999 } }]; },
    changeSession: () => { session = 'other-session'; },
    addForeignUser: () => { branch.push({ id: `foreign-${++seq}`, type: 'message', message: { role: 'user', content: 'unregistered', timestamp: 999 } }); },
    addState: () => { branch.push({ id: `state-${++seq}`, type: 'custom', customType: 'extension-state', data: {} }); },
    startForeignAudio: () => { speechBusy = true; },
    setPending: value => { pending = value; },
    submitDraft: () => { const text = editor.trim(); key('\r'); editor = ''; events.input({ type: 'input', source: 'interactive', text }, ctx); start('user', text); },
    receiverError: () => receiver.onError(new Error('receiver failure')), receiverStarts: () => receiverStarts,
    closeSpeech: () => speeches.at(-1).close(), closeForeign: releaseForeign,
    releaseSubmission: () => { for (const value of delayed.splice(0)) startVoice(value); } };
}

module.exports = { fixture };
