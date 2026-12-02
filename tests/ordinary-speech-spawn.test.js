const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { spawn } = require('node:child_process');
const tick = () => new Promise(resolve => setImmediate(resolve));
const within = promise => {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(Error('Ordinary speech fixture deadline')), 5000); })]).finally(() => clearTimeout(timer));
};

test('attributed ordinary reply traverses real segmented children without audio or overlap', { timeout: 15000 }, async t => {
  const { install } = await import('../voice-review.ts');
  const api = await import('../spike/response-speech.mjs');
  const fixture = path.resolve(__dirname, 'fixtures/ordinary-speech-adapter.mjs');
  const args = [fixture, '--literal', 'arg with spaces ;$(not-a-command)'];
  const options = { voice: 'fixture' };
  const batches = [Array(16).fill('A'.repeat(512)), ['B'.repeat(512), 'C']];
  const text = 'A'.repeat(512 * 16) + 'B'.repeat(512) + 'C';
  const env = { SystemRoot: process.env.SystemRoot || process.env.SYSTEMROOT || 'C:\\Windows',
    PI_VOICE_TTS_COMMAND: process.execPath, PI_VOICE_TTS_ARGS: JSON.stringify(args), PI_VOICE_TTS_OPTIONS: JSON.stringify(options),
    NODE_OPTIONS: '--invalid-fixture-parent-injection', OPENAI_API_KEY: 'FIXTURE_PARENT_SENTINEL' };
  const events = {}, shortcuts = {}, flags = {}, jobs = [], children = [], branch = [], submissions = [], failures = [];
  let terminal, capture, idle = true, editor = '', live = 0, maxLive = 0, starts = 0, singleStarts = 0, owner;
  let resolveDone, rejectDone;
  const done = new Promise((resolve, reject) => { resolveDone = resolve; rejectDone = reject; });
  // A failing synchronous source path can reject before the test begins awaiting.
  done.catch(() => {});
  const fail = error => { failures.push(error); rejectDone(error); };
  const ctx = { mode: 'tui', hasUI: true, isIdle: () => idle, hasPendingMessages: () => false,
    sessionManager: { getSessionId: () => 'spawn-fixture', getLeafId: () => branch.at(-1)?.id ?? 'root', getBranch: () => branch },
    ui: { getEditorText: () => editor, setEditorText: value => { editor = value; }, setWidget() {}, setStatus() {},
      notify: value => { if (/Speech playback (failed|not started)|Invalid speech acknowledgement|closure not confirmed/.test(value)) fail(Error(value)); },
      onTerminalInput: listener => { terminal = listener; return () => { terminal = undefined; }; } } };
  const pi = { registerFlag: (name, spec) => { flags[name] = spec.default; }, getFlag: name => name === 'voice-auto-send' ? 'on' : flags[name],
    on: (name, handler) => { events[name] = handler; }, registerShortcut: (name, spec) => { shortcuts[name] = spec.handler; }, registerCommand() {},
    sendUserMessage(question, submitOptions) {
      submissions.push({ question, submitOptions });
      events.input({ type: 'input', source: 'extension', text: question }, ctx); idle = false;
      events.before_agent_start({ type: 'before_agent_start', messageType: 'user', prompt: question }, ctx);
      const message = { role: 'user', timestamp: 1, content: [{ type: 'text', text: question }] };
      branch.push({ id: 'voice-user', type: 'message', message });
      events.agent_start({ type: 'agent_start' }, ctx); events.message_start({ type: 'message_start', message }, ctx);
    } };
  const speech = { busy: api.speechBusy, stop: api.stopSpeech, whenIdle: api.waitSpeechIdle,
    start() { singleStarts++; const error = Error('Long final used single-text request'); fail(error); throw error; },
    startSegments(segments, callbacks) {
      const index = starts++;
      try { assert.deepEqual(segments, batches[index]); assert.equal(idle, true); }
      catch (error) { fail(error); throw error; }
      const job = { segments: [...segments], progress: [] }; jobs.push(job);
      job.ticket = api.startSpeechSegments(segments, { ...callbacks, env,
        onProgress: count => { job.progress.push(count); callbacks.onProgress(count); },
        spawn(command, actualArgs, spec) {
          try {
            assert.equal(live, 0, 'a new child must wait for native close');
            assert.equal(command, process.execPath); assert.deepEqual(actualArgs, args); assert.equal(spec.shell, false);
            assert.equal(spec.stdio[2], 'ignore'); assert.equal(spec.env.OPENAI_API_KEY, undefined); assert.equal(spec.env.NODE_OPTIONS, undefined);
            const logical = globalThis[Symbol.for('pi-voice-bridge.ordinary-playback')]; assert.ok(logical);
            if (!owner) owner = logical; else assert.equal(logical, owner, 'logical ownership must survive between children');
          } catch (error) { fail(error); throw error; }
          const child = spawn(command, actualArgs, spec), record = { child, closed: false };
          children.push(record); live++; maxLive = Math.max(maxLive, live);
          record.nativeClosed = new Promise(resolve => child.once('close', (code, signal) => {
            live--; record.closed = true; record.result = { code, signal };
            record.logicalHeldAtClose = globalThis[Symbol.for('pi-voice-bridge.ordinary-playback')] === owner;
            resolve(record.result);
          }));
          child.once('error', error => { record.error = error.code || error.name; });
          const end = child.stdin.end.bind(child.stdin);
          child.stdin.end = (bytes, ...rest) => { record.request = JSON.parse(bytes.toString('utf8')); record.bytes = bytes.length; return end(bytes, ...rest); };
          return child;
        } });
      job.ticket.closed.then(result => {
        job.result = result;
        if (!result.ok) fail(Error(`Ordinary speech child failed: ${result.reason}`));
        if (jobs.length === 2 && jobs.every(value => value.result?.ok)) resolveDone();
      }, fail);
      return job.ticket;
    } };
  install(pi, { speech, settingsStore: { file: '(fixture memory)', read: () => ({ ttsCommand: process.execPath, ttsArgs: args, ttsOptions: options }), update() { throw Error('Unexpected settings save'); } },
    spawn() { assert.equal(capture, undefined); capture = new EventEmitter(); capture.connected = true; capture.send = () => {}; capture.kill = () => { capture.killed = true; }; return capture; } });
  t.after(async () => {
    await events.session_shutdown({}, ctx);
    if (capture?.connected) { capture.connected = false; capture.emit('close', 1, null); }
    let fallback = false;
    for (const job of jobs) if (job.ticket) {
      const record = children[jobs.indexOf(job)];
      if (record && !record.closed) {
        const confirmed = await within(job.ticket.stop());
        if (!confirmed && !record.closed) { fallback = true; record.child.kill(); }
      }
      await within(job.ticket.closed);
    }
    await Promise.all(children.map(record => within(record.nativeClosed)));
    assert.equal(fallback, false, 'manual fixture cleanup is not a successful product stop');
  });
  assert.equal(api.speechBusy(), false);
  await events.session_start({}, ctx);
  shortcuts.f6(ctx); capture.emit('message', { type: 'ready' }); capture.emit('message', { type: 'recording' });
  terminal('\x1b[18~'); capture.emit('message', { type: 'processing', reason: 'manual' }); capture.emit('message', { type: 'result', text: 'Fixture voice question' });
  capture.connected = false; capture.emit('close', 0, null);
  assert.deepEqual(submissions, [{ question: 'Fixture voice question', submitOptions: { expandPromptTemplates: false } }]);
  const message = { role: 'assistant', timestamp: 2, stopReason: 'stop', content: [{ type: 'text', text }] };
  branch.push({ id: 'voice-reply', type: 'message', message }); events.message_start({ type: 'message_start', message }, ctx);
  const messages = [branch[0].message, message], original = structuredClone(messages);
  events.agent_end({ type: 'agent_end', messages }, ctx); assert.equal(starts, 0, 'agent_end alone cannot start speech');
  idle = true; events.agent_settled({ type: 'agent_settled', aborted: false }, ctx);
  await within(done); await tick(); await Promise.all(children.map(record => within(record.nativeClosed)));
  if (failures.length) throw failures[0];
  assert.equal(singleStarts, 0); assert.equal(starts, 2); assert.equal(children.length, 2); assert.equal(maxLive, 1); assert.equal(live, 0);
  assert.deepEqual(jobs.map(job => job.segments), batches); assert.equal(jobs.flatMap(job => job.segments).join(''), text);
  assert.deepEqual(jobs.map(job => job.progress), [Array.from({ length: 16 }, (_, i) => i + 1), [1, 2]]);
  for (let i = 0; i < children.length; i++) {
    assert.deepEqual(children[i].result, { code: 0, signal: null }); assert.equal(children[i].error, undefined);
    assert.equal(children[i].logicalHeldAtClose, true); assert.ok(children[i].bytes <= 32768);
    assert.deepEqual(children[i].request, { segments: batches[i], options });
  }
  assert.deepEqual(messages, original); assert.equal(editor, ''); assert.equal(api.speechBusy(), false);
  assert.equal(globalThis[Symbol.for('pi-voice-bridge.ordinary-playback')], undefined);
});
