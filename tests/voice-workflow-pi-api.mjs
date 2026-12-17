// HC3: source-checkout workflow against the explicitly selected installed Pi.
// Real loader, runner, session entries, headless TUI input and editor. Synthetic
// agent events, capture IPC and playback streams; no terminal or engine starts.
import assert from 'node:assert/strict';
import children from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import host from './pi-host.cjs';

const source = fileURLToPath(new URL('../', import.meta.url));
const entry = path.join(source, 'voice-review.ts');
const captureScript = path.join(source, 'spike', 'stt-mic.mjs');
const keys = { f6: '\x1b[17~', f7: '\x1b[18~', esc: '\x1b', enter: '\r' };
const draft = 'A café in the transcript';
const edited = `${draft}?`;
const ttsArgs = ['--synthetic-adapter'];
const ttsOptions = { language: 'en' };
const report = message => console.log(`HC3 ${message}`);
const drain = async () => { for (let i = 0; i < 4; i++) await new Promise(resolve => setImmediate(resolve)); };

function guardEffects(adapter, sttAdapter) {
  const violations = [], calls = [], restores = [];
  let expected;
  const forbid = what => { violations.push(what); throw new Error(`HC3 forbids ${what}`); };
  const replace = (obj, key, value) => {
    const original = obj[key];
    obj[key] = value;
    restores.push(() => { obj[key] = original; });
  };
  replace(net.Socket.prototype, 'connect', () => forbid('socket connection'));
  replace(net.Server.prototype, 'listen', () => forbid('server listen'));
  replace(globalThis, 'fetch', () => forbid('fetch'));
  for (const key of ['exec', 'execSync', 'execFile', 'execFileSync', 'fork', 'spawnSync']) {
    replace(children, key, () => forbid(`child_process.${key}`));
  }
  replace(children, 'spawn', (command, args, options) => {
    const kind = command === process.execPath && args?.[0] === captureScript ? 'capture' : command === adapter ? 'speech' : undefined;
    if (!kind || kind !== expected || calls.some(call => call.open)) return forbid('unexpected or overlapping child_process.spawn');
    expected = undefined;
    const child = new EventEmitter();
    const call = { kind, args, options, open: true, kills: 0, sent: [] };
    calls.push(call);
    child.kill = () => { call.kills++; return true; }; // Not a close.
    call.close = (code = 0, signal = null) => {
      assert.ok(call.open, 'Virtual child closed twice');
      call.open = false;
      child.emit('close', code, signal);
    };
    if (kind === 'capture') {
      child.connected = true;
      child.send = (frame, cb) => { call.sent.push(frame); cb?.(); };
      call.frame = frame => child.emit('message', frame);
    } else {
      child.stdout = new EventEmitter();
      child.stdout.setEncoding = encoding => { call.encoding = encoding; };
      child.stdin = new EventEmitter();
      child.stdin.end = bytes => { call.sent.push(bytes); };
      call.frames = (...frames) => child.stdout.emit('data', frames.map(frame => JSON.stringify(frame) + '\n').join(''));
    }
    return child;
  });
  syncBuiltinESMExports();
  return {
    forbid, calls,
    expect(kind) { assert.equal(expected, undefined, 'Previous expected spawn was not observed'); expected = kind; },
    check() { assert.deepEqual(violations, [], 'An effect guard failed, possibly inside a caught handler'); },
    take(kind) {
      assert.equal(expected, undefined, `Expected one ${kind} spawn`);
      const call = calls.at(-1);
      assert.equal(call?.kind, kind);
      assert.equal(call.open, true);
      assert.equal(call.options.shell, false);
      if (kind === 'capture') {
        assert.deepEqual(call.args, [captureScript, '--pi-ipc-manual']);
        assert.deepEqual(call.options.stdio, ['ignore', 'ignore', 'ignore', 'ipc']);
        assert.equal(call.options.env.PI_VOICE_STT_ADAPTER, sttAdapter);
      } else {
        assert.deepEqual(call.args, ttsArgs);
        assert.deepEqual(call.options.stdio, ['pipe', 'pipe', 'ignore']);
        assert.equal(call.encoding, 'utf8');
      }
      return call;
    },
    restore() { for (const restore of restores.reverse()) restore(); syncBuiltinESMExports(); },
  };
}

async function runWorkflow({ api, ExtensionRunner, tui, cwd, agentDir, seam }, selected, scenario) {
  const loader = new api.DefaultResourceLoader({ cwd, agentDir,
    settingsManager: api.SettingsManager.inMemory({ packages: [], extensions: [] }),
    additionalExtensionPaths: [source], noExtensions: true, noSkills: true, noThemes: true,
    noPromptTemplates: true, noContextFiles: true });
  await loader.reload();
  const loaded = loader.getExtensions();
  assert.deepEqual(loaded.errors, []);
  assert.equal(loaded.extensions.length, 1);
  assert.equal(fs.realpathSync(loaded.extensions[0].resolvedPath), fs.realpathSync(entry));
  const session = api.SessionManager.inMemory(cwd);
  assert.ok(session.getSessionId(), 'Real SessionManager must supply a session ID');
  const runner = new ExtensionRunner(loaded.extensions, loaded.runtime, cwd, session,
    new Proxy({}, { get: () => seam.forbid('model registry access') }));
  const forbiddenCore = () => seam.forbid('core submission/provider action');
  const errors = [], notices = [], listeners = new Set(), statuses = new Map(), submitted = [], extensionWrites = [];
  const shortcutsSeen = [], shortcutRuns = [];
  let idle = true, timestamp = 0, escaped = 0;
  runner.onError(error => errors.push(error));
  runner.bindCore({ sendMessage: forbiddenCore, sendUserMessage: forbiddenCore, setModel: forbiddenCore }, {
    isIdle: () => idle, hasPendingMessages: () => false, isProjectTrusted: () => true,
    getModel: () => undefined, getScopedModels: () => [], getSignal: () => undefined,
    abort: forbiddenCore, shutdown: forbiddenCore, compact: forbiddenCore, executeTool: forbiddenCore,
    getContextUsage: () => undefined, getSystemPrompt: () => '',
  });
  const shell = {
    inputListeners: listeners, overlayStack: [],
    consumeTerminalColorResponse: () => false, consumeTerminalColorSchemeReport: () => false,
    consumeCellSizeResponse: () => false, getVisibleOverlayFocusRestore: () => ({ status: 'none' }),
    requestRender() {}, requestImmediateRender() {},
  };
  const editor = new tui.Editor(shell, { borderColor: value => value });
  editor.onSubmit = text => submitted.push(text); // Never forward to AgentSession/provider.
  const dialog = () => seam.forbid('UI dialog');
  runner.setUIContext({
    notify: (message, level) => notices.push({ message, level }),
    setStatus: (key, value) => statuses.set(key, value), setWidget() {},
    onTerminalInput(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    getEditorText: () => editor.getText(),
    setEditorText: value => { extensionWrites.push(value); editor.setText(value); },
    select: dialog, confirm: dialog, input: dialog, editor: dialog, custom: dialog,
  }, 'tui');
  for (const [name, spec] of runner.getFlags()) if (spec.default !== undefined) runner.setFlagValue(name, spec.default);
  if (selected) runner.setFlagValue('voice-reader', 'on'); // Startup only, not an in-session toggle.
  const shortcuts = runner.getShortcuts({});
  for (const name of ['f6', 'f7']) assert.equal(typeof shortcuts.get(name)?.handler, 'function');
  shell.focusedComponent = { handleInput(data) {
    // Connect the host runner registry to the focused editor without starting Pi's InteractiveMode.
    for (const [name, shortcut] of shortcuts) if (tui.matchesKey(data, name)) {
      shortcutsSeen.push(name);
      shortcutRuns.push(Promise.resolve(shortcut.handler(runner.createContext())));
      return;
    }
    if (data === keys.esc) escaped++; // Observable fallthrough to a headless interrupt stub.
    editor.handleInput(data);
  } };
  const check = () => {
    seam.check();
    assert.deepEqual(errors, [], 'Pi runner must not swallow a handler failure');
    assert.deepEqual(notices.filter(({ level }) => level === 'error'), [], 'Unexpected VoiceBridge error notification');
  };
  const emit = async event => { await runner.emit(event); check(); };
  const key = async data => {
    tui.TuiBase.prototype.handleTerminalInput.call(shell, data);
    await Promise.all(shortcutRuns.splice(0));
    await drain();
    check();
  };
  const prompt = async (text, reply, { aborted = false, deferAnchor = false, allowSpeech = false } = {}) => {
    const count = seam.calls.length;
    assert.deepEqual(await runner.emitInput(text, undefined, 'interactive'), { action: 'continue' });
    idle = false;
    const before = await runner.emitBeforeAgentStart({ messageType: 'user', prompt: text }, { cwd });
    assert.deepEqual(before.messages, []);
    check();
    await emit({ type: 'agent_start' });
    const user = { role: 'user', timestamp: ++timestamp, content: [{ type: 'text', text }] };
    const assistant = { role: 'assistant', timestamp: ++timestamp, stopReason: 'stop', content: [{ type: 'text', text: reply }] };
    for (const message of [user, assistant]) {
      await emit({ type: 'message_start', message });
      assert.equal(await runner.emitMessageEnd({ type: 'message_end', message }), undefined);
      if (message === user || !deferAnchor) session.appendMessage(message);
    }
    await emit({ type: 'agent_end', messages: [user, assistant] });
    await drain();
    assert.equal(seam.calls.length, count, 'Do not play ordinary speech before settlement or a reader final without its anchor');
    const settle = async () => {
      if (allowSpeech) seam.expect('speech');
      idle = true;
      await emit({ type: 'agent_settled', aborted });
      await drain();
      assert.equal(seam.calls.length, count + Number(allowSpeech), `Unexpected playback at settlement: ${text}`);
      check();
    };
    if (!deferAnchor) await settle();
    return { assistant, settle, userLeaf: deferAnchor ? session.getLeafId() : undefined };
  };
  const command = async args => {
    const handler = runner.getCommand('voice')?.handler;
    assert.equal(typeof handler, 'function');
    await handler(args, runner.createCommandContext());
    await drain();
    check();
  };
  const readerStatus = async (queued, pending, holds = 'none') => {
    const at = notices.length;
    await command('status');
    assert.deepEqual(notices.slice(at), [{ level: 'info',
      message: `Reading: ${queued} replies queued, ${pending} awaiting provenance; holds: ${holds}.` }]);
  };
  try {
    await emit({ type: 'session_start', reason: 'startup' });
    assert.equal(listeners.size, 1);
    assert.deepEqual(seam.calls, [], 'Load and startup must start no child');
    await scenario({ key, editor, submitted, extensionWrites, shortcutsSeen, escaped: () => escaped,
      statuses, session, seam, prompt, command, readerStatus });
    assert.ok(seam.calls.every(call => !call.open), 'Workflow must leave no open virtual children');
    check();
  } finally {
    try {
      for (const call of seam.calls) if (call.open) call.close(null, 'SIGTERM');
      await runner.emit({ type: 'session_shutdown' });
      await drain();
    } finally { runner.invalidate('HC3 workflow finished'); }
  }
  assert.equal(listeners.size, 0, 'Host UI listener must be removed at shutdown');
  check();
}

function payload(player, expected) {
  assert.equal(player.sent.length, 1, 'Exactly one TTS request on stdin');
  assert.ok(Buffer.isBuffer(player.sent[0]), 'TTS request must be UTF-8 bytes');
  assert.deepEqual(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(player.sent[0])), { ...expected, options: ttsOptions });
}

async function ordinary({ key, editor, submitted, extensionWrites, shortcutsSeen, statuses, session, seam, prompt }) {
  async function beginCapture() {
    const at = seam.calls.length;
    seam.expect('capture');
    await key(keys.f6);
    assert.equal(seam.calls.length, at + 1);
    assert.equal(shortcutsSeen.at(-1), 'f6');
    const call = seam.take('capture');
    assert.deepEqual(call.sent, [], 'No record command before child ready');
    call.frame({ type: 'ready' });
    call.frame({ type: 'recording' });
    assert.deepEqual(call.sent, [{ type: 'record', maxSeconds: 60 }]);
    assert.match(statuses.get('voice-review'), /^Listening/);
    return call;
  }
  async function finishCapture(call) {
    const seen = shortcutsSeen.length;
    await key(keys.f7);
    assert.equal(shortcutsSeen.length, seen, 'Only the terminal listener owns an active F7');
    assert.deepEqual(call.sent, [{ type: 'record', maxSeconds: 60 }, { type: 'finish' }]);
    call.frame({ type: 'processing', reason: 'manual' });
  }
  async function makeDraft() {
    const leaf = session.getLeafId(), writes = extensionWrites.length, sent = submitted.length;
    const call = await beginCapture();
    await finishCapture(call);
    call.frame({ type: 'result', text: draft });
    await drain();
    assert.equal(editor.getText(), '', 'Capture result alone cannot write the draft');
    assert.equal(extensionWrites.length, writes);
    assert.equal(session.getLeafId(), leaf);
    assert.equal(submitted.length, sent);
    call.close();
    assert.equal(call.kills, 0);
    assert.equal(editor.getText(), draft, 'Successful child close writes a draft');
    assert.deepEqual(extensionWrites.slice(writes), [draft]);
    assert.equal(session.getLeafId(), leaf, 'Dictation does not mutate the conversation');
    assert.equal(submitted.length, sent, 'Dictation does not submit');
    assert.match(statuses.get('voice-review'), /^Voice draft ready/);
  }
  editor.setText('Existing keyboard draft');
  await key(keys.f6);
  assert.deepEqual(seam.calls, []);
  assert.deepEqual(extensionWrites, []);
  assert.equal(editor.getText(), 'Existing keyboard draft', 'F6 must not replace an occupied editor');
  editor.setText('');

  const replaced = await beginCapture();
  await finishCapture(replaced);
  replaced.frame({ type: 'result', text: draft });
  editor.setText('Editor replaced before close'); // No terminal input or cancellation event.
  replaced.close();
  assert.equal(replaced.kills, 0);
  assert.deepEqual(extensionWrites, [], 'Late close cannot overwrite editor text');
  assert.equal(editor.getText(), 'Editor replaced before close');
  editor.setText('');

  const cancelled = await beginCapture();
  await finishCapture(cancelled);
  await key(keys.esc);
  assert.equal(cancelled.kills, 1);
  const count = seam.calls.length;
  await key(keys.f6);
  assert.equal(seam.calls.length, count, 'A kill request does not release capture ownership');
  cancelled.frame({ type: 'result', text: 'Late result after Escape' });
  cancelled.close(); // Even clean exit cannot revive a cancelled operation.
  await drain();
  assert.equal(seam.calls.length, count, 'Cancelled capture must not schedule a delayed restart');
  assert.equal(editor.getText(), '');
  assert.deepEqual(extensionWrites, []);
  assert.deepEqual(submitted, []);
  assert.equal(session.getLeafId(), null);
  report('negative controls: existing/replacement text kept; Escape + late clean close writes nothing, and kill does not free capture');

  await makeDraft();
  await key('?');
  assert.equal(editor.getText(), edited, 'Actual editor processes the keyboard edit');
  assert.match(statuses.get('voice-review'), /^Voice draft ready/);
  await key(keys.enter);
  assert.deepEqual(submitted, [edited], 'Actual editor submits the edited draft once');
  assert.equal(editor.getText(), '');
  const reply = 'The café is on the left.';
  await prompt(submitted[0], reply, { allowSpeech: true });
  const player = seam.take('speech');
  payload(player, { text: reply });
  player.frames({ type: 'synthesizing' }, { type: 'speaking' });
  assert.match(statuses.get('voice-review'), /^Reading response/);
  player.frames({ type: 'done' });
  await drain();
  assert.match(statuses.get('voice-review'), /^Reading response/, 'Speech done alone is not closure');
  player.close();
  await drain();
  assert.equal(statuses.get('voice-review'), undefined);
  assert.equal(player.kills, 0);
  assert.equal(session.buildSessionContext().messages.at(-1).content[0].text, reply);
  report('F6/F7 IPC → successful close → unsent draft → real editor edit/Enter → matched settled turn → one ordinary speech request and close');

  // Same interactive source and exact text, but no owned draft on the second turn.
  editor.setText(edited);
  await key(keys.enter);
  assert.deepEqual(submitted, [edited, edited]);
  await prompt(submitted.at(-1), reply);
  await makeDraft();
  await key('?');
  await key(keys.enter);
  assert.deepEqual(submitted, [edited, edited, edited]);
  // Deliberately keep a stop-shaped visible final: the runner's aborted settlement must veto it.
  await prompt(submitted.at(-1), reply, { aborted: true });
  assert.equal(seam.calls.filter(call => call.kind === 'speech').length, 1);
  report('negative controls: same-text unrelated turn and matching but aborted turn stayed silent (saved reader permission ON, no selection)');
}

async function reader({ key, escaped, editor, submitted, session, seam, prompt, command, readerStatus }) {
  const first = 'First segment. ', second = 'Second segment.';
  editor.setText('Typed reader prompt');
  await key(keys.enter);
  assert.deepEqual(submitted, ['Typed reader prompt']);
  const { assistant, settle, userLeaf } = await prompt(submitted[0], first + second, { deferAnchor: true });
  await readerStatus(0, 1);
  const anchor = session.appendMessage(assistant);
  assert.equal(session.getLeafId(), anchor);
  const origin = session.getSessionId();
  // The actual final now exists in this session but belongs to a different branch.
  session.branch(userLeaf);
  const sibling = session.appendMessage({ ...structuredClone(assistant), timestamp: assistant.timestamp + 1 });
  assert.notEqual(sibling, anchor);
  assert.equal(session.getSessionId(), origin);
  assert.ok(!session.getBranch().some(({ id }) => id === anchor));
  await settle();
  await readerStatus(0, 1);
  await key(keys.esc);
  assert.equal(escaped(), 1, 'A provenance-only final does not own Escape');
  assert.deepEqual(seam.calls, [], 'A same-text foreign branch must not start playback');

  session.branch(anchor);
  assert.equal(session.getLeafId(), anchor);
  seam.expect('speech');
  await command('resume');
  const player = seam.take('speech');
  payload(player, { segments: [first, second] });
  await readerStatus(1, 0);
  player.frames({ type: 'synthesizing' }, { type: 'speaking', index: 0 }, { type: 'segment-done', index: 0 }, { type: 'speaking', index: 1 });
  await key(keys.esc);
  assert.equal(escaped(), 1, 'Active reader owns Escape');
  assert.equal(player.kills, 1);
  await readerStatus(1, 0, 'user');
  await command('resume');
  assert.equal(seam.calls.length, 1, 'Resume must await actual playback close, not only kill');
  seam.expect('speech');
  player.close(null, 'SIGTERM');
  await drain();
  const resumed = seam.take('speech');
  assert.notEqual(resumed, player);
  payload(resumed, { segments: [second] }); // Acknowledged first segment does not replay; unacknowledged second does.
  resumed.frames({ type: 'synthesizing' }, { type: 'speaking', index: 0 }, { type: 'segment-done', index: 0 }, { type: 'done' });
  await readerStatus(1, 0);
  resumed.close();
  await drain();
  await readerStatus(0, 0);
  assert.equal(seam.calls.length, 2);
  assert.equal(resumed.kills, 0);
  assert.equal(session.buildSessionContext().messages.at(-1).content[0].text, first + second);
  report('reader: missing/foreign real branch anchor stayed pending; original leaf played batch; acked prefix not replayed; resume and dequeue waited for close');
}

const piRoot = host.resolveHost();
const tuiPath = host.resolveHostDependency('@earendil-works/pi-tui', piRoot);
const piVersion = JSON.parse(fs.readFileSync(path.join(piRoot, 'package.json'), 'utf8')).version;
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-workflow-pi-api-'));
const originalEnv = { ...process.env }, originalCwd = process.cwd();
function replaceEnv(values) {
  // Assign individual keys so Windows' native environment (os.homedir, loader)
  // sees the isolation as well as JavaScript's process.env lookups.
  for (const key of Object.keys(process.env)) if (!Object.hasOwn(values, key)) delete process.env[key];
  Object.assign(process.env, values);
}
const home = path.join(temp, 'home'), agentDir = path.join(home, 'agent'), cwd = path.join(temp, 'project');
const tempDir = path.join(home, 'tmp'), sttAdapter = path.join(temp, 'nonexistent-stt.mjs'), adapter = path.join(temp, 'nonexistent-tts.exe');
let seam;
try {
  for (const dir of [agentDir, cwd, tempDir]) fs.mkdirSync(dir, { recursive: true });
  replaceEnv({
    ...Object.fromEntries(['SystemRoot', 'WINDIR'].flatMap(key => process.env[key] ? [[key, process.env[key]]] : [])),
    HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home,
    TEMP: tempDir, TMP: tempDir, PI_CODING_AGENT_DIR: agentDir, JITI_FS_CACHE: '0',
  });
  process.chdir(cwd);
  assert.equal(fs.realpathSync(os.homedir()), fs.realpathSync(home));
  const settings = path.join(agentDir, 'voice-bridge.json');
  const saved = JSON.stringify({ version: 1, values: { sttEnabled: true, ttsEnabled: true,
    sttAdapter, ttsCommand: adapter, ttsArgs, ttsOptions, finalReaderEnabled: true } }) + '\n';
  fs.writeFileSync(settings, saved, { flag: 'wx' });
  seam = guardEffects(adapter, sttAdapter);
  const api = await host.loadHostModule('api', piRoot);
  const { ExtensionRunner } = await host.loadHostModule('runner', piRoot);
  const { Editor, matchesKey } = await import(pathToFileURL(tuiPath).href);
  const { TuiBase } = await import(pathToFileURL(path.join(path.dirname(tuiPath), 'tui.js')).href);
  const tui = { Editor, matchesKey, TuiBase };
  assert.equal(fs.realpathSync(api.getAgentDir()), fs.realpathSync(agentDir));
  assert.equal(typeof TuiBase?.prototype?.handleTerminalInput, 'function');
  report(`Pi ${piVersion}, Node ${process.versions.node}, ${process.platform}/${process.arch}; source entry ${entry}; host ${piRoot}`);
  const context = { api, ExtensionRunner, tui, cwd, agentDir, seam };
  await runWorkflow(context, false, ordinary);
  // Same isolated process, fresh loader and runner; startup flags model separate selections.
  seam.calls.length = 0;
  await runWorkflow(context, true, reader);
  assert.equal(fs.readFileSync(settings, 'utf8'), saved, 'Workflow must not rewrite settings');
  assert.ok(!fs.existsSync(adapter) && !fs.existsSync(sttAdapter), 'No engine fixture is executable');
  seam.check();
} finally {
  seam?.restore();
  replaceEnv(originalEnv);
  process.chdir(originalCwd);
  fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
}
report('PASS real source loader/runner/session and headless terminal/editor dispatch; no unexpected effects or runner errors');
report('NOT CHECKED physical TUI, CLI shortcut setup, real AgentSession/provider delivery, native engines/devices, installers or package installation');
