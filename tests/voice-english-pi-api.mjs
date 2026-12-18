// ON5: run this source-checkout probe against the explicitly selected offline npm install.
// Real Pi loader/runner, wizard, preferences and diagnostics; script only the UI,
// the assistant turn and the process/asset boundaries. No engines are executable.
import assert from 'node:assert/strict';
import children from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import host from './pi-host.cjs';

const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const script = fileURLToPath(import.meta.url);
const sttEnglish = { language: 'en' };
const ttsEnglish = { language: 'en-us', voice: 'af_heart' };
const sttItalian = { language: 'it' };
const ttsItalian = { language: 'it', voice: 'im_nicola' };
const initial = { sttEnabled: false, ttsEnabled: false, autoSend: false, maxSeconds: 23,
  busySteering: true, finalReaderEnabled: true, remoteControlEnabled: true };
const modes = { STT: [true, false], TTS: [false, true], Both: [true, true] };
const draftText = 'Synthetic dictated question';
const replyText = 'Synthetic assistant reply';
const tick = () => new Promise(resolve => setImmediate(resolve));
const report = message => console.log(`ON5 ${message}`);

function installedPackage() {
  const value = process.env.PI_VOICE_TEST_PACKAGE;
  assert.ok(value && path.isAbsolute(value), 'Set PI_VOICE_TEST_PACKAGE to the absolute offline-installed pi-voice-bridge directory');
  const root = fs.realpathSync(value);
  assert.equal(path.basename(root), 'pi-voice-bridge', 'Expected the installed package, not the checkout');
  assert.equal(path.basename(path.dirname(root)), 'node_modules', 'Expected a real node_modules install, not a link to the checkout');
  const manifest = readJson(path.join(root, 'package.json'));
  assert.equal(manifest.name, 'pi-voice-bridge');
  assert.ok(typeof manifest.version === 'string' && manifest.version.length > 0);
  assert.deepEqual(manifest.pi?.extensions, ['./voice-review.ts']);
  return { root, version: manifest.version };
}

function layout(root) {
  const sttRuntime = path.join(root, 'recorder');
  const kokoroDir = path.join(root, 'kokoro');
  return { sttRuntime, sttModels: path.join(sttRuntime, 'models'), kokoroDir, python: path.join(kokoroDir, 'fake-python.exe') };
}

// Only these synthetic files can get a pinned logical size/digest. Pin values
// are fixture metadata, not computed from or compared to real model assets.
const modelFixtures = p => [
  [p.sttModels, 'whisper-medium-Q8_0.gguf', 831538144, '09e6a65e7de377aa5b10bae24608bc6f8ca2ed04b3993ef10d4a02bcd9a82adf'],
  [p.sttModels, 'silero-vad-v6.2-F32.gguf', 1241056, '0d871a800c420fdd5d1b17a3aea4296d1c39608f0ff4a9295eb76457eb1c88e6'],
  [path.join(p.kokoroDir, 'models'), 'kokoro-v1.0.onnx', 325505369, 'beb0d1848dee9a49da392cc3df26958d46cfa35d321edf434f52949153f0df3a'],
  [path.join(p.kokoroDir, 'models'), 'voices-v1.0.bin', 28214398, 'bca610b8308e8d99f32e6fe4197e7ec01679264efed0cac9140fe9c29f1fbf7d'],
].map(([dir, name, size, digest]) => ({ file: path.join(dir, name), size, digest, bytes: `ON5 synthetic ${name}\n` }));

function fixtureFiles(root, mode) {
  const p = layout(root);
  const write = (file, data) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data, { flag: 'wx' });
  };
  if (mode !== 'TTS') {
    const modules = path.join(p.sttRuntime, 'node_modules');
    for (const id of ['@handy-computer/recorder', 'koffi']) {
      write(path.join(modules, id, 'package.json'), '{"main":"index.cjs"}');
      write(path.join(modules, id, 'index.cjs'), 'throw Error("ON5 fixture must never be imported");\n');
    }
    write(path.join(modules, 'transcribe-cpp/dist/index.js'), 'throw Error("ON5 fixture must never be imported");\n');
    write(path.join(modules, '@transcribe-cpp/win32-x64-cpu-vulkan/transcribe.dll'), 'Not a DLL');
  }
  if (mode !== 'STT') write(p.python, 'Not an executable');
  for (const [index, model] of modelFixtures(p).entries()) {
    if (index < 2 ? mode !== 'TTS' : mode !== 'STT') write(model.file, model.bytes);
  }
  const agentDir = path.join(root, 'agent');
  fs.mkdirSync(agentDir);
  if (mode !== 'Both') write(path.join(agentDir, 'voice-bridge.json'), JSON.stringify({ version: 1, values: initial }) + '\n');
}

// Internal workers may only use their live parent's newly created run directory.
// A direct --worker invocation must fail before loading Pi or editing fixtures.
function assertWorkerProfile(root, mode, phase) {
  const runRoot = path.dirname(root);
  assert.match(path.basename(runRoot), /^voice-english-pi-api-[A-Za-z0-9]+$/);
  assert.equal(path.basename(root), mode);
  const token = process.env.ON5_WORKER_TOKEN;
  assert.match(token ?? '', /^[0-9a-f]{64}$/, 'Missing parent run token');
  const mark = path.join(runRoot, 'run-marker.json');
  assert.ok(fs.lstatSync(mark).isFile());
  const marker = readJson(mark);
  assert.ok(marker.token === token && marker.pid === process.ppid, 'Worker must belong to this probe parent');
  const expected = path.join(root, `project-${phase}`);
  assert.equal(fs.realpathSync(process.cwd()), expected);
  assert.equal(process.env.PI_CODING_AGENT_DIR, path.join(root, 'agent'));
  for (const dir of [runRoot, root, expected, path.join(root, 'agent')]) assert.equal(fs.realpathSync(dir), dir, 'Worker profile must not redirect');
  const file = path.join(root, 'agent', 'voice-bridge.json');
  if (mode === 'Both' && phase === 'setup') assert.equal(fs.existsSync(file), false);
  else assert.ok(fs.lstatSync(file).isFile(), 'Worker settings must be an ordinary file');
  delete process.env.ON5_WORKER_TOKEN;
}

function savedValues(mode, p, italian = false) {
  const [sttEnabled, ttsEnabled] = modes[mode];
  return { ...(mode === 'Both' ? {} : initial), sttEnabled, ttsEnabled,
    ...(sttEnabled ? { sttRuntime: p.sttRuntime, sttModels: p.sttModels, sttOptions: italian ? sttItalian : sttEnglish } : {}),
    ...(ttsEnabled ? { kokoroDir: p.kokoroDir, python: p.python, ttsOptions: italian ? ttsItalian : ttsEnglish } : {}) };
}

function workerGuards(p, artifact, violations) {
  const forbid = what => { violations.push(what); throw Error(`ON5 forbids ${what}`); };
  const models = modelFixtures(p);
  const modelFiles = new Map(models.map(m => [m.file, m]));
  const originalStat = fs.statSync, originalStream = fs.createReadStream, originalHash = crypto.createHash;
  const streams = [], spawns = [], open = new Set();
  // Real file existence/streaming, synthetic logical size and digest only. A
  // missing file fails real stat; changed bytes return the real digest below.
  fs.statSync = (file, ...args) => {
    const stat = originalStat(file, ...args), model = modelFiles.get(file);
    if (model && stat?.isFile()) {
      if (Number(stat.size) > 128) forbid('oversized synthetic model file');
      stat.size = typeof stat.size === 'bigint' ? BigInt(model.size) : model.size;
    }
    return stat;
  };
  fs.createReadStream = (file, options) => {
    const model = modelFiles.get(file);
    if (!model && /(?:\.gguf|\.onnx|voices-v1\.0\.bin)$/i.test(String(file))) return forbid('unapproved model read');
    if (model) {
      assert.deepEqual(options, { end: model.size }, 'Diagnostic must bound the synthetic model read');
      streams.push(path.basename(file));
    }
    return originalStream(file, model ? { ...options, end: 128 } : options);
  };
  // Digest translation is keyed to the exact synthetic bytes, not to the check
  // order or the expected success of a wizard. Other hashes (e.g. branch IDs) are real.
  const digestByFixture = new Map(models.map(m => [originalHash('sha256').update(m.bytes).digest('hex'), m.digest]));
  crypto.createHash = (algorithm, ...args) => {
    const hash = originalHash(algorithm, ...args);
    if (algorithm !== 'sha256') return hash;
    const digest = hash.digest.bind(hash);
    hash.digest = encoding => {
      const result = digest(encoding);
      return encoding === 'hex' ? digestByFixture.get(result) ?? result : result;
    };
    return hash;
  };
  net.Socket.prototype.connect = () => forbid('network socket connect');
  globalThis.fetch = () => forbid('fetch');
  for (const key of ['exec', 'execSync', 'execFile', 'execFileSync', 'fork', 'spawnSync']) children[key] = () => forbid(`child_process.${key}`);
  const sttScript = path.join(artifact, 'spike', 'stt-mic.mjs');
  const ttsScript = path.join(artifact, 'spike', 'kokoro-speak.py');
  let expected;
  children.spawn = (executable, args, options) => {
    const kind = expected;
    expected = undefined;
    const isSTT = executable === process.execPath && args?.[0] === sttScript;
    const isTTS = executable === p.python && args?.at(-1) === ttsScript;
    if ((kind !== 'stt' || !isSTT) && (kind !== 'tts' || !isTTS)) return forbid('unexpected adapter/installer spawn (including fallback)');
    assert.equal(open.size, 0, 'No overlap between virtual children');
    const child = new EventEmitter();
    const call = { child, args, options, frames: [], killed: false };
    spawns.push(call); open.add(call);
    child.kill = () => { call.killed = true; return true; };
    call.close = (code = 0, signal = null) => {
      assert.ok(open.delete(call), 'Virtual child closed twice');
      child.emit('close', code, signal);
    };
    if (isSTT) {
      child.connected = true;
      child.send = (frame, cb) => { call.frames.push(frame); cb?.(); };
    } else {
      child.stdout = new EventEmitter(); child.stdout.setEncoding = encoding => assert.equal(encoding, 'utf8');
      child.stdin = new EventEmitter(); child.stdin.end = bytes => { call.payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); };
    }
    return child;
  };
  syncBuiltinESMExports();
  return { spawns, streams, open, forbid, expect(kind) { assert.equal(expected, undefined); expected = kind; } };
}

const choice = (title, answer, first) => ({ kind: 'select', title, answer, first });
const input = (title, answer, placeholder) => ({ kind: 'input', title, answer, placeholder });
const approval = { kind: 'confirm', title: 'Approve all writes, downloads and processes?', answer: true };

async function runWorker(artifact, root, mode, phase) {
  const p = layout(root), agentDir = path.join(root, 'agent'), file = path.join(agentDir, 'voice-bridge.json');
  const cwd = process.cwd();
  assert.equal(fs.realpathSync(process.env.PI_CODING_AGENT_DIR), fs.realpathSync(agentDir));
  const violations = [], notices = [], listeners = new Set(), errors = [];
  const seam = workerGuards(p, artifact, violations);
  const { getAgentDir, SettingsManager, DefaultResourceLoader, SessionManager } = await host.loadHostModule('api');
  const { ExtensionRunner } = await host.loadHostModule('runner');
  assert.equal(fs.realpathSync(getAgentDir()), fs.realpathSync(agentDir));
  const loader = new DefaultResourceLoader({ cwd, agentDir, settingsManager: SettingsManager.inMemory({ packages: [], extensions: [] }),
    additionalExtensionPaths: [artifact], noExtensions: true, noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true });
  await loader.reload();
  const loaded = loader.getExtensions();
  assert.deepEqual(loaded.errors, []);
  assert.equal(loaded.extensions.length, 1);
  assert.equal(fs.realpathSync(loaded.extensions[0].resolvedPath), fs.realpathSync(path.join(artifact, 'voice-review.ts')));
  const session = SessionManager.inMemory(cwd);
  const runner = new ExtensionRunner(loaded.extensions, loaded.runtime, cwd, session,
    new Proxy({}, { get: () => seam.forbid('model registry') }));
  let idle = true, editor = '', dialog, turnNumber = 0;
  const forbiddenCore = () => seam.forbid('session submission/provider action');
  runner.bindCore({ sendMessage: forbiddenCore, sendUserMessage: forbiddenCore, setModel: forbiddenCore }, {
    isIdle: () => idle, hasPendingMessages: () => false, getModel: () => undefined, getScopedModels: () => [],
    getSignal: () => undefined, isProjectTrusted: () => true, shutdown: forbiddenCore, abort: forbiddenCore,
    getContextUsage: () => undefined, compact: forbiddenCore, getSystemPrompt: () => '', executeTool: forbiddenCore,
  });
  runner.onError(error => errors.push(error));
  const next = (kind, title, opts) => {
    assert.ok(opts?.signal instanceof AbortSignal && !opts.signal.aborted, `Live dialog signal: ${kind}`);
    const step = dialog?.steps.shift();
    assert.ok(step, `Unexpected ${kind} dialog: ${title.split('\n')[0]}`);
    assert.equal(kind, step.kind);
    assert.ok(title.startsWith(step.title), `Expected ${step.title}, got ${title.split('\n')[0]}`);
    return step;
  };
  function page(title, options, opts, type) {
    assert.equal(dialog?.type, type);
    assert.ok(opts?.signal instanceof AbortSignal && !opts.signal.aborted);
    const [heading, ...lines] = title.split('\n');
    const match = / — (\d+)\/(\d+)$/.exec(heading);
    assert.ok(match, 'Expected numbered review page');
    const [, n, total] = match.map(Number);
    assert.equal(n, dialog.pages.length + 1);
    dialog.pages.push(lines.join('\n'));
    dialog.total = total;
    assert.ok(total >= n && total <= 40);
    const answer = type === 'config' ? 'Continue' : n < total ? 'Next' : 'Close';
    assert.ok(options.includes(answer));
    return answer;
  }
  runner.setUIContext({
    notify: (message, level) => notices.push({ message, level }),
    onTerminalInput: listener => { listeners.add(listener); return () => listeners.delete(listener); },
    setStatus() {}, setWidget() {}, getEditorText: () => editor, setEditorText: value => { editor = value; },
    select: async (title, options, opts) => {
      if (title.startsWith('Review setup plan —')) return page(title, options, opts, 'config');
      if (title.startsWith('VoiceBridge doctor —')) return page(title, options, opts, 'doctor');
      const step = next('select', title, opts);
      if (step.first) assert.equal(options[0], step.first);
      if (step.title.startsWith('TTS-only reading scope')) assert.match(title, /does not read ordinary Pi typed replies[\s\S]*--voice-reader on/);
      assert.ok(options.includes(step.answer), `Missing selection: ${step.answer}`);
      return step.answer;
    },
    input: async (title, placeholder, opts) => {
      const step = next('input', title, opts);
      if (step.placeholder !== undefined) assert.equal(placeholder, step.placeholder);
      return step.answer;
    },
    confirm: async (title, message, opts) => {
      assert.match(message, /0 reference installation plan\(s\)/);
      assert.match(message, /No audio test/);
      assert.equal(dialog.pages.length, dialog.total);
      assert.ok(dialog.pages.length > 0);
      if (dialog.beforeApproval) dialog.beforeApproval();
      return next('confirm', title, opts).answer;
    },
    editor: async () => seam.forbid('unexpected JSON editor'),
  }, 'tui');
  for (const [name, spec] of runner.getFlags()) if (spec.default !== undefined) runner.setFlagValue(name, spec.default);
  // Seeded modes prove saved capture preferences win over a conflicting flag.
  // Both starts entirely from defaults and stays draft-first.
  if (mode !== 'Both') runner.setFlagValue('voice-auto-send', 'on');
  if (phase === 'reader') runner.setFlagValue('voice-reader', 'on');

  const handler = runner.getCommand('voice-bridge')?.handler;
  assert.equal(typeof handler, 'function');
  const runDialog = async (type, steps, beforeApproval) => {
    const start = notices.length;
    dialog = { type, steps, pages: [], beforeApproval };
    await handler(type, runner.createCommandContext());
    const result = { pages: dialog.pages.join('\n'), notices: notices.slice(start) };
    assert.equal(dialog.steps.length, 0, JSON.stringify(result.notices));
    assert.ok(dialog.total > 0 && dialog.pages.length === dialog.total, JSON.stringify(result.notices));
    dialog = undefined;
    return result;
  };
  const fileBytes = () => fs.existsSync(file) ? fs.readFileSync(file) : undefined;
  const assertSaved = values => assert.deepEqual(readJson(file), { version: 1, values });
  const exactMode = (text, stt, tts) => assert.match(text, new RegExp(`sttEnabled: ${stt}\\s+ttsEnabled: ${tts}`));
  async function doctor(active, desired, { pending = [], summary, reader = false, checks } = {}) {
    const before = fs.readFileSync(file), spawns = seam.spawns.length;
    const result = await runDialog('doctor', []);
    assert.deepEqual(result.notices, []);
    assert.deepEqual(fs.readFileSync(file), before, 'Doctor is read-only');
    assert.equal(seam.spawns.length, spawns, 'Doctor starts no processes');
    const flat = result.pages.replace(/\s+/g, ' ');
    const sections = /Resolved desired configuration \(saved > CLI bootstrap > environment > defaults\) (.*?) Active runtime snapshot (.*?) Process reader and control selection (.*?) Pending reload \(loaded preferences vs desired; no automatic changes\) (.*?) Check /.exec(flat);
    assert.ok(sections, 'Expected separate desired/active/pending doctor sections');
    exactMode(sections[1], ...desired);
    exactMode(sections[2], ...active);
    assert.match(sections[3], new RegExp(`Reader selected for this process: ${reader ? 'yes' : 'no'}\\.`));
    assert.match(sections[3], /Remote receiver selected for this process: no\./);
    if (pending.length) for (const key of pending) assert.ok(sections[4].split(' ').includes(key), `Expected pending ${key}`);
    else assert.equal(sections[4], '(none)');
    assert.match(flat, summary ?? /Active static checks passed\./);
    const defaultChecks = [new RegExp(`Check stt${active[0] ? '\\.capture\\.0 — ok' : ' — not-required'}`),
      new RegExp(`Check tts${active[1] ? '\\.python — ok' : ' — not-required'}`)];
    for (const expectation of checks ?? defaultChecks) assert.match(flat, expectation);
    return flat;
  }
  const wizardSteps = (kind, intent) => {
    const steps = [choice('Voice modes', kind)];
    if (kind === 'TTS') steps.push(choice('TTS-only reading scope', 'Continue backend-only preparation'));
    if (kind !== 'TTS') steps.push(choice('STT backend', 'Existing reference'),
      input('Recorder runtime absolute path', intent === 'keep' ? '' : p.sttRuntime, intent === 'keep' ? p.sttRuntime : undefined),
      input('Models absolute path', intent === 'keep' ? '' : p.sttModels, intent === 'keep' ? p.sttModels : undefined),
      choice('STT JSON options (Whisper language presets)', { english: 'English', italian: 'Italian', keep: 'Keep current' }[intent], intent === 'english' ? 'English' : 'Keep current'));
    if (kind !== 'STT') steps.push(choice('TTS backend', 'Existing reference'),
      input('Kokoro root absolute path', intent === 'keep' ? '' : p.kokoroDir, intent === 'keep' ? p.kokoroDir : undefined),
      input('Python executable absolute path', intent === 'keep' ? '' : p.python, intent === 'keep' ? p.python : undefined),
      choice('TTS JSON options (Kokoro language/voice presets)', { english: 'English (US) — Heart', italian: 'Italian — Nicola', keep: 'Keep current' }[intent], intent === 'english' ? 'English (US) — Heart' : 'Keep current'));
    return [...steps, approval];
  };
  async function configure(intent, expected, failure) {
    const before = fileBytes(), spawns = seam.spawns.length, reads = seam.streams.length;
    const result = await runDialog('config', wizardSteps(mode, intent), () => {
      assert.deepEqual(fileBytes(), before, 'Review is before writes');
      assert.equal(seam.streams.length, reads, 'Model checks are after approval');
      assert.equal(seam.spawns.length, spawns, 'Review starts no processes');
    });
    assert.equal(seam.spawns.length, spawns, 'Existing-reference setup starts no processes');
    const [reviewPatch, reviewed] = result.pages.split('Reviewed resolved inputs and provenance:');
    assert.ok(reviewed, 'Expected resolved-input review');
    if (intent === 'keep') {
      assert.doesNotMatch(reviewPatch, /"(?:sttOptions|ttsOptions|sttRuntime|sttModels|python|kokoroDir)"/);
      for (const key of ['sttOptions', 'ttsOptions']) assert.match(reviewed, new RegExp(`"${key}":\\s*\\{\\s*"intent": "Keep current",\\s*"currentSource": "saved",\\s*"resolvedSource": "saved"`));
    } else {
      for (const key of ['sttOptions', 'ttsOptions']) {
        const match = new RegExp(`"${key}":\\s*(\\{[^}]*\\})`).exec(reviewPatch);
        if (expected[key]) assert.deepEqual(JSON.parse(match?.[1] ?? 'null'), expected[key]);
        else assert.equal(match, null);
      }
    }
    const failures = result.notices.filter(({ level }) => level === 'error');
    const saves = result.notices.filter(({ message }) => message.startsWith('Saved to '));
    if (failure) {
      assert.equal(failures.length, 1, JSON.stringify(result.notices));
      assert.match(failures[0].message, failure);
      assert.equal(saves.length, 0);
      assert.deepEqual(fs.readFileSync(file), before);
    } else {
      assert.deepEqual(failures, []);
      assert.equal(saves.length, 1);
      assert.match(saves[0].message, /reload JSON preferences explicitly/);
      assertSaved(expected);
      if (intent === 'keep') assert.deepEqual(fs.readFileSync(file), before);
    }
  }

  const key = value => {
    assert.equal(listeners.size, 1, 'Expected the installed terminal-input listener');
    return [...listeners][0](value);
  };
  async function capture(expectedOptions, enabled) {
    const shortcut = runner.getShortcuts({}).get('f6');
    assert.ok(shortcut, 'Packaged shortcut not registered');
    const before = seam.spawns.length;
    if (enabled) seam.expect('stt');
    await shortcut.handler(runner.createContext());
    if (!enabled) {
      assert.equal(seam.spawns.length, before);
      assert.ok(notices.some(({ message }) => message === 'STT disabled in active settings.'));
      return;
    }
    assert.equal(seam.spawns.length, before + 1);
    const call = seam.spawns.at(-1);
    assert.deepEqual(call.args.slice(1), ['--pi-ipc-manual']);
    assert.equal(call.options.shell, false);
    assert.deepEqual(call.options.stdio, ['ignore', 'ignore', 'ignore', 'ipc']);
    const env = call.options.env;
    assert.equal(env.PI_VOICE_STT_RUNTIME, p.sttRuntime);
    assert.equal(env.PI_VOICE_STT_MODELS, p.sttModels);
    assert.deepEqual(JSON.parse(env.PI_VOICE_STT_OPTIONS), expectedOptions);
    assert.equal(env.PI_VOICE_STT_ADAPTER, undefined, 'Must select the reference adapter');
    assert.equal(env.PI_VOICE_TTS_OPTIONS, undefined, 'STT IPC must not get TTS options');
    call.child.emit('message', { type: 'ready' });
    call.child.emit('message', { type: 'recording' });
    assert.deepEqual(key('\x1b[18~'), { consume: true });
    call.child.emit('message', { type: 'processing', reason: 'manual' });
    call.child.emit('message', { type: 'result', text: draftText });
    assert.equal(editor, '', 'Capture result alone does not deliver');
    call.close();
    assert.deepEqual(call.frames, [{ type: 'record', maxSeconds: mode === 'Both' ? 60 : initial.maxSeconds }, { type: 'finish' }]);
    assert.equal(call.killed, false);
    assert.equal(editor, draftText, 'Capture closure produces the unsent draft');
    assert.deepEqual(session.getBranch(), [], 'Capture alone does not start a turn');
  }
  async function syntheticTurn({ voice, options, reader = false }) {
    const before = seam.spawns.length;
    const prompt = voice ? editor : 'Synthetic typed question';
    if (voice) {
      assert.equal(editor, draftText);
      key('\r'); // Installed listener arms this draft; emulate only the editor submission.
      editor = '';
    }
    await runner.emitInput(prompt, undefined, 'interactive');
    idle = false;
    await runner.emitBeforeAgentStart({ messageType: 'user', prompt }, { cwd });
    await runner.emit({ type: 'agent_start' });
    const user = { role: 'user', timestamp: ++turnNumber, content: [{ type: 'text', text: prompt }] };
    const assistant = { role: 'assistant', timestamp: ++turnNumber, stopReason: 'stop', content: [{ type: 'text', text: replyText }] };
    for (const message of [user, assistant]) {
      await runner.emit({ type: 'message_start', message });
      if (!reader || message === user) session.appendMessage(message);
    }
    // Ordinary attribution waits for settlement. The explicitly selected reader
    // instead requires a current-branch assistant entry, even before settlement.
    if (options) seam.expect('tts');
    await runner.emit({ type: 'agent_end', messages: [user, assistant] });
    assert.equal(seam.spawns.length, before, reader ? 'Reader must wait for branch provenance' : 'Ordinary speech must wait for settlement');
    if (reader) session.appendMessage(assistant);
    idle = true;
    await runner.emit({ type: 'agent_settled', aborted: false });
    await tick();
    assert.equal(seam.spawns.length, before + (options ? 1 : 0), 'Unexpected playback count for synthetic turn');
    if (!options) return;
    const call = seam.spawns.at(-1);
    assert.deepEqual(call.args.slice(0, -1), ['-I', '-B', '-X', 'utf8']);
    assert.equal(call.options.shell, false);
    assert.deepEqual(call.options.stdio, ['pipe', 'pipe', 'ignore']);
    assert.equal(call.options.env.PI_VOICE_KOKORO_DIR, p.kokoroDir);
    assert.equal(call.options.env.PI_VOICE_STT_OPTIONS, undefined);
    assert.deepEqual(call.payload, { ...(reader ? { segments: [replyText] } : { text: replyText }), options });
    const ack = reader
      ? [{ type: 'synthesizing' }, { type: 'speaking', index: 0 }, { type: 'segment-done', index: 0 }, { type: 'done' }]
      : ['synthesizing', 'speaking', 'done'].map(type => ({ type }));
    call.child.stdout.emit('data', ack.map(frame => JSON.stringify(frame) + '\n').join(''));
    call.close();
    await tick();
    assert.equal(call.killed, false);
    assert.equal(seam.spawns.length, before + 1, 'Playback never retried or fell back');
    assert.equal(session.getBranch().at(-1).message.content[0].text, replyText);
  }

  const direction = modes[mode];
  const english = savedValues(mode, p), italian = savedValues(mode, p, true);
  try {
    await runner.emit({ type: 'session_start', reason: 'startup' });
    // The retained 0.1.5 entry predates the setup hint. A development pack can
    // have the same version, so identify that entry by its frozen manifest hash
    // (= sha256 of `git show v0.1.5:voice-review.ts`). Every other entry must
    // show the hint whenever its documented precondition holds.
    const legacyEntry = crypto.hash('sha256', fs.readFileSync(path.join(artifact, 'voice-review.ts')), 'hex') ===
      'c47bd356a44c7e93d6ce9974a7d6f51a8159bd9e8c70edbc786044d719d75110';
    const systemDrive = path.parse(process.env.SystemRoot ?? '').root.toLowerCase();
    const blankStart = mode === 'Both' && phase === 'setup';
    const onSystemDrive = systemDrive !== '' && path.parse(artifact).root.toLowerCase() === systemDrive;
    const expectHint = !legacyEntry && blankStart && onSystemDrive;
    assert.deepEqual(notices, expectHint ? [{ level: 'info',
      message: 'VoiceBridge could not find default speech files. Run /voice-bridge config to choose or prepare backends.' }] : []);
    assert.equal(seam.spawns.length, 0, 'Startup is not consent to spawn');
    if (blankStart) {
      // Silence passes only for the legacy entry; otherwise state that the hint was not exercised.
      const hint = legacyEntry ? { state: 'not-applicable', reason: 'retained 0.1.5 entry predates the hint' }
        : onSystemDrive ? { state: 'checked' } : { state: 'not-checked', reason: 'installed package is not on the Windows system drive' };
      report(`Blank profile startup: ${expectHint ? 'one setup hint' : 'silent'}, no spawn`);
      if (hint.state === 'not-checked') console.log(`NOT CHECKED: first-run hint (${hint.reason})`);
      console.log(`FIRST_RUN_HINT ${JSON.stringify({ probe: 'english', ...hint })}`);
    }
    if (phase === 'setup') {
      if (mode === 'Both') assert.equal(fileBytes(), undefined, 'Both must start from a blank profile');
      else assertSaved(initial);
      if (mode === 'TTS') {
        fs.unlinkSync(p.python);
        try { await configure('english', english, /Static validation failed:.*fake-python\.exe: file missing or unreadable; Prepare the reference Python runtime\./); }
        finally { fs.writeFileSync(p.python, 'Not an executable', { flag: 'wx' }); }
        report(`${mode} missing Python: actionable error, unchanged settings, no spawn/fallback; restoring only the fixture permits setup`);
      }
      if (mode === 'STT') {
        // Negative control for the synthetic digest seam: same file and logical
        // size, wrong bytes. The real diagnostic comparison must reject it.
        const model = modelFixtures(p)[0];
        fs.writeFileSync(model.file, model.bytes.replace('synthetic', 'incorrect'));
        try { await configure('english', english, /Static validation failed:.*whisper-medium-Q8_0\.gguf: sha256 mismatch; Provision the pinned model/); }
        finally { fs.writeFileSync(model.file, model.bytes); }
        report(`${mode} synthetic hash negative: digest mismatch blocked the save, without fallback`);
      }
      await configure('english', english);
      if (mode === 'Both') {
        await doctor(direction, direction, { pending: ['sttRuntime', 'sttModels', 'sttOptions', 'kokoroDir', 'python', 'ttsOptions'],
          summary: /Active static check failed\./, checks: [/Check stt\.model\.0 — missing\/invalid/, /Check tts\.python — missing\/invalid/] });
      } else {
        const pending = [...(direction[0] ? ['sttEnabled', 'sttOptions'] : []), ...(direction[1] ? ['ttsEnabled', 'ttsOptions'] : [])];
        await doctor([false, false], direction, { pending, summary: /Pending activation; desired configuration not checked\./ });
      }
      report(`${mode} English wizard: ${mode === 'Both' ? 'blank profile/defaults' : 'preserved saved preferences'}; review then exact save, backend choices pending, no spawn`);
    } else {
      const keep = phase === 'keep';
      assertSaved(keep ? italian : english);
      const bytes = fs.readFileSync(file);
      await doctor(direction, direction, { reader: phase === 'reader' });
      const requests = seam.streams.splice(0);
      assert.deepEqual(requests, modelFixtures(p).filter((_, index) => direction[index < 2 ? 0 : 1]).map(m => path.basename(m.file)), 'Doctor checks only active model directions');
      await capture(keep ? sttItalian : sttEnglish, direction[0]);
      if (mode === 'TTS') await syntheticTurn({ voice: false, options: phase === 'reader' ? ttsEnglish : undefined, reader: phase === 'reader' });
      else {
        await syntheticTurn({ voice: true, options: direction[1] ? (keep ? ttsItalian : ttsEnglish) : undefined });
        await syntheticTurn({ voice: false });
      }
      assert.deepEqual(fs.readFileSync(file), bytes, 'Activation and simulated use do not write preferences');
      if (phase === 'italian') {
        await configure('italian', italian);
        await doctor(direction, direction, { pending: ['sttOptions', 'ttsOptions'], summary: /Pending activation; desired configuration not checked\./ });
        report('Both Italian wizard: explicit it / it+im_nicola saved; pending in the English process');
      }
      if (keep) {
        await configure('keep', italian);
        await doctor(direction, direction);
        report('Both Keep current: unchanged reference paths and Italian options; saved provenance, byte-identical settings, no pending change');
      }
      const stt = direction[0] ? `STT env ${keep ? 'it' : 'en'} / IPC draft` : 'STT blocked';
      const tts = phase === 'reader' ? 'reader-selected TTS stdin en-us/af_heart' : mode === 'TTS' ? 'unselected reader stays silent' : direction[1] ? `attributed TTS stdin ${keep ? 'it/im_nicola' : 'en-us/af_heart'}; typed turn silent` : 'TTS stays silent';
      report(`${mode} ${phase}: fresh-process active checks, ${stt}; ${tts}; settings unchanged by use`);
    }
    assert.deepEqual(errors, [], 'Pi runner must not swallow a handler failure');
    assert.deepEqual(violations, [], 'No unexpected actions may be swallowed');
    assert.equal(seam.open.size, 0);
  } finally {
    for (const call of [...seam.open]) call.close(null, 'SIGTERM');
    await runner.emit({ type: 'session_shutdown' });
    runner.invalidate('ON5 worker finished');
  }
  assert.equal(listeners.size, 0);
  assert.deepEqual(errors, []);
  assert.deepEqual(violations, []);
  report(`worker ${mode}/${phase} complete pid=${process.pid}`);
}

function runParent({ root: artifact, version }) {
  const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'voice-english-pi-api-'));
  try {
    const token = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(path.join(temp, 'run-marker.json'), JSON.stringify({ pid: process.pid, token }), { flag: 'wx' });
    report(`Pi 1.10.0, Node ${process.versions.node}, ${process.platform}/${process.arch}; installed VoiceBridge ${version}: ${artifact}`);
    for (const mode of Object.keys(modes)) {
      const root = path.join(temp, mode);
      fixtureFiles(root, mode);
      const phases = mode === 'Both' ? ['setup', 'italian', 'keep'] : mode === 'TTS' ? ['setup', 'activate', 'reader'] : ['setup', 'activate'];
      for (const phase of phases) {
        const cwd = path.join(root, `project-${phase}`), home = path.join(root, `home-${phase}`), tmp = path.join(home, 'tmp');
        fs.mkdirSync(cwd); fs.mkdirSync(tmp, { recursive: true });
        const env = Object.fromEntries(['SystemRoot', 'WINDIR'].flatMap(key => process.env[key] ? [[key, process.env[key]]] : []));
        Object.assign(env, { HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home,
          TEMP: tmp, TMP: tmp, PI_CODING_AGENT_DIR: path.join(root, 'agent'), JITI_FS_CACHE: '0',
          PI_VOICE_PI_ROOT: process.env.PI_VOICE_PI_ROOT, PI_VOICE_PI_INSTALL_ROOT: process.env.PI_VOICE_PI_INSTALL_ROOT,
          PI_VOICE_TEST_PACKAGE: artifact, ON5_WORKER_TOKEN: token,
        });
        // No voice bootstrap for blank Both setup. Later launches prove the
        // saved presets/paths outrank these deliberately conflicting inputs.
        if (mode !== 'Both' || phase !== 'setup') Object.assign(env, {
          PI_VOICE_STT_OPTIONS: '{"language":"fr"}', PI_VOICE_TTS_OPTIONS: '{"language":"es","voice":"ef_dora"}',
          PI_VOICE_STT_RUNTIME: path.join(root, 'unselected-recorder'), PI_VOICE_STT_MODELS: path.join(root, 'unselected-stt-models'),
          PI_VOICE_KOKORO_DIR: path.join(root, 'unselected-kokoro'), PI_VOICE_PYTHON: path.join(root, 'unselected-python.exe'),
        });
        const result = children.spawnSync(process.execPath, [script, '--worker', root, mode, phase], {
          cwd, env, shell: false, windowsHide: true, encoding: 'utf8', timeout: 30000, maxBuffer: 128 * 1024,
        });
        if (result.stdout) process.stdout.write(result.stdout);
        if (result.stderr) process.stderr.write(result.stderr);
        report(`exit ${mode}/${phase}: ${result.status}, signal=${result.signal ?? 'none'}${result.error ? `, error=${result.error.code}` : ''}`);
        assert.ifError(result.error);
        assert.equal(result.status, 0, `Worker ${mode}/${phase} failed`);
        assert.match(result.stdout, new RegExp(`^ON5 worker ${mode}/${phase} complete pid=\\d+$`, 'm'));
      }
    }
    report('PASS scripted wizard/review/save, fresh host activation, reference launch envelopes, missing/corrupt synthetic assets and no fallback.');
    report('NOT CHECKED terminal rendering, Pi CLI /reload handling, package byte identity, real model hashes, installers, provider, engines, inference or physical audio.');
  } finally { fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 }); }
}

const artifact = installedPackage();
const piRoot = host.resolveHost();
assert.ok(path.isAbsolute(process.env.PI_VOICE_PI_INSTALL_ROOT ?? ''), 'Set PI_VOICE_PI_INSTALL_ROOT to the absolute reviewed Pi installation');
host.resolveHostDependency('@earendil-works/pi-tui', piRoot);
assert.equal(readJson(path.join(piRoot, 'package.json')).version, '1.10.0');
assert.equal(`${process.platform}/${process.arch}`, 'win32/x64');
const args = process.argv.slice(2);
if (!args.length) runParent(artifact);
else {
  const [worker, root, mode, phase] = args;
  assert.ok(args.length === 4 && worker === '--worker' && path.isAbsolute(root) && Object.hasOwn(modes, mode) && ['setup', 'activate', 'reader', 'italian', 'keep'].includes(phase), 'Internal worker arguments invalid');
  assertWorkerProfile(root, mode, phase);
  await runWorker(artifact.root, root, mode, phase);
}
