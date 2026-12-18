// Real installed Pi resource loader + extension runner, scripted dialog cancellation.
// No model, network, native audio, global settings, or UI-rendering claim.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import host from './pi-host.cjs';

const piRoot = host.resolveHost();
const packageDirectory = process.env.PI_VOICE_TEST_PACKAGE || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-config-pi-api-'));
const agentDir = path.join(temp, 'agent'), cwd = path.join(temp, 'project');
fs.mkdirSync(agentDir); fs.mkdirSync(cwd);
const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = agentDir;
const originalSpawn = childProcess.spawn;
let attempts = 0, runner;
childProcess.spawn = () => { attempts++; throw Error('Child process forbidden in cancel-only Pi API smoke'); };
syncBuiltinESMExports();
try {
  const api = await host.loadHostModule('api', piRoot);
  const { ExtensionRunner } = await host.loadHostModule('runner', piRoot);
  const settingsManager = api.SettingsManager.inMemory({ packages: [], extensions: [] });
  const loader = new api.DefaultResourceLoader({ cwd, agentDir, settingsManager,
    additionalExtensionPaths: [packageDirectory], noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true });
  await loader.reload();
  const loaded = loader.getExtensions();
  assert.deepEqual(loaded.errors, []);
  assert.equal(loaded.extensions.length, 1);
  const sessionManager = api.SessionManager.inMemory(cwd);
  runner = new ExtensionRunner(loaded.extensions, loaded.runtime, cwd, sessionManager, new Proxy({}, { get(_target, key) { throw Error(`Model registry access forbidden: ${String(key)}`); } }));
  const errors = [], notices = [], dialogs = [], listeners = new Set();
  const answers = [];
  runner.onError(error => errors.push(error));
  const ui = { notify: (...args) => notices.push(args), onTerminalInput: fn => { listeners.add(fn); return () => listeners.delete(fn); },
    setStatus() {}, setWidget() {}, getEditorText: () => '', setEditorText() {},
    select: async (title, options, dialogOptions) => { dialogs.push({ title, options, dialogOptions }); return title.startsWith('Review setup plan') ? 'Continue' : answers.shift(); },
    input: async (_title, _placeholder, dialogOptions) => { assert.ok(dialogOptions.signal instanceof AbortSignal); return answers.shift(); },
    editor: async (_title, prefill) => { assert.equal(typeof prefill, 'string'); return answers.shift(); },
    confirm: async (_title, message, dialogOptions) => { assert.ok(dialogOptions.signal instanceof AbortSignal); assert.match(message, /No audio test/); return answers.shift(); } };
  runner.setUIContext(ui, 'tui');
  for (const [name, spec] of runner.getFlags()) if (spec.default !== undefined) runner.setFlagValue(name, spec.default);
  await runner.emit({ type: 'session_start', reason: 'startup' });
  // TS6: the first-run hint oracle (ON1) either runs or reports NOT CHECKED with its reason; it never skips silently.
  // A replay may target an older archive, so an external package or runtime override is not asserted.
  const hintCount = list => list.filter(([text]) => text.includes('/voice-bridge config')).length;
  const onSystemDrive = dir => process.platform === 'win32' && path.parse(dir).root.toLowerCase() === path.parse(process.env.SystemRoot ?? '').root.toLowerCase();
  const hasCache = dir => !!fs.lstatSync(path.join(dir, '.cache'), { throwIfNoEntry: false });
  const blockers = [];
  if (process.env.PI_VOICE_TEST_PACKAGE) blockers.push('external package replay; an older archive may predate the hint');
  if (process.env.PI_VOICE_STT_MODELS || process.env.PI_VOICE_STT_ADAPTER) blockers.push('PI_VOICE_STT_MODELS/PI_VOICE_STT_ADAPTER override changes the defaults');
  if (process.platform !== 'win32') blockers.push('not Windows');
  let hint;
  if (blockers.length) hint = { state: 'not-checked', reason: blockers.join('; ') };
  else if (onSystemDrive(packageDirectory) && !hasCache(packageDirectory)) {
    assert.equal(hintCount(notices), 1);
    assert.equal(attempts, 0);
    assert.equal(fs.existsSync(path.join(agentDir, 'voice-bridge.json')), false);
    hint = { state: 'checked', via: 'checkout' };
  } else if (onSystemDrive(temp)) {
    // The checkout cannot show the hint (.cache present or off the system drive): load an isolated copy of
    // the shipped sources, which has no .cache, on the system drive, through the same real loader/runner.
    const copy = path.join(temp, 'shipped-copy');
    fs.mkdirSync(copy);
    for (const name of ['voice-review.ts', 'package.json', 'spike', 'resources']) {
      if (fs.existsSync(path.join(packageDirectory, name))) fs.cpSync(path.join(packageDirectory, name), path.join(copy, name), { recursive: true, filter: source => !['.cache', 'node_modules', '__pycache__'].includes(path.basename(source)) });
    }
    assert.equal(hasCache(copy), false);
    const isolatedLoader = new api.DefaultResourceLoader({ cwd, agentDir, settingsManager, additionalExtensionPaths: [copy], noSkills: true, noThemes: true, noPromptTemplates: true, noContextFiles: true });
    await isolatedLoader.reload();
    const isolated = isolatedLoader.getExtensions();
    assert.deepEqual(isolated.errors, []);
    assert.equal(isolated.extensions.length, 1);
    assert.equal(fs.realpathSync(isolated.extensions[0].resolvedPath), fs.realpathSync(path.join(copy, 'voice-review.ts')));
    const isolatedRunner = new ExtensionRunner(isolated.extensions, isolated.runtime, cwd, api.SessionManager.inMemory(cwd), new Proxy({}, { get(_target, key) { throw Error(`Model registry access forbidden: ${String(key)}`); } }));
    const isolatedNotices = [], isolatedErrors = [];
    isolatedRunner.onError(error => isolatedErrors.push(error));
    isolatedRunner.setUIContext({ notify: (...args) => isolatedNotices.push(args), onTerminalInput: () => () => {}, setStatus() {}, setWidget() {}, getEditorText: () => '', setEditorText() {} }, 'tui');
    for (const [name, spec] of isolatedRunner.getFlags()) if (spec.default !== undefined) isolatedRunner.setFlagValue(name, spec.default);
    await isolatedRunner.emit({ type: 'session_start', reason: 'startup' });
    await isolatedRunner.emit({ type: 'session_start', reason: 'startup' });
    assert.equal(hintCount(isolatedNotices), 1, JSON.stringify(isolatedNotices));
    assert.deepEqual(isolatedErrors, []);
    assert.equal(attempts, 0);
    assert.equal(fs.existsSync(path.join(agentDir, 'voice-bridge.json')), false);
    await isolatedRunner.emit({ type: 'session_shutdown' });
    hint = { state: 'checked', via: 'isolated copy', why: hasCache(packageDirectory) ? 'checkout has .cache' : 'checkout is off the system drive' };
  } else hint = { state: 'not-checked', reason: 'neither the checkout nor the temp directory is on the Windows system drive' };
  console.log(hint.state === 'checked' ? `PASS first-run hint: exactly one${hint.via === 'isolated copy' ? ', once per process' : ''}, no effects (${hint.via}${hint.why ? `; ${hint.why}` : ''}).` : `NOT CHECKED: first-run hint (${hint.reason})`);
  console.log(`FIRST_RUN_HINT ${JSON.stringify({ probe: 'config', ...hint })}`);
  const config = runner.getCommand('voice-bridge');
  assert.ok(config);
  assert.deepEqual(config.getArgumentCompletions('con'), [{ value: 'config', label: 'config' }]);
  await config.handler('config', runner.createCommandContext());
  assert.equal(dialogs.length, 1, JSON.stringify(notices));
  assert.ok(dialogs[0].dialogOptions.signal instanceof AbortSignal);
  assert.equal(fs.existsSync(path.join(agentDir, 'voice-bridge.json')), false);
  assert.equal(attempts, 0);
  assert.deepEqual(errors, []);
  assert.equal(notices.some(([, level]) => level === 'error'), false, JSON.stringify(notices));
  // Exercise proposals through Pi's real agent directory and scripted UI. Do not
  // require older, independently retained packages to implement new suggestions.
  if (!process.env.PI_VOICE_TEST_PACKAGE) {
    const originalInput = ui.input, originalConfirm = ui.confirm, prompts = [], firstDialog = dialogs.length;
    let declined = false;
    const stable = path.join(agentDir, 'voice-bridge');
    const proposed = [path.join(stable, 'stt-runtime'), path.join(stable, 'kokoro')];
    ui.input = async (title, placeholder, options) => {
      prompts.push({ title, placeholder });
      return originalInput(title, placeholder, options);
    };
    ui.confirm = async (title, message, options) => {
      assert.equal(declined, false, 'a single decision covers both plans');
      assert.match(message, /2 reference installation plan\(s\)/);
      assert.equal(fs.existsSync(stable), false);
      assert.equal(fs.existsSync(path.join(agentDir, 'voice-bridge.json')), false);
      assert.equal(await originalConfirm(title, message, options), false);
      declined = true;
      return false;
    };
    // Empty directory input accepts the suggestion, never installation consent.
    // Use inert absolute placeholders for both tools and explicitly decline.
    answers.push('Both', 'Install reference', '', path.join(temp, 'npm-cli.js'), 'English',
      'Install reference', '', path.join(temp, 'python.exe'), 'English (US) — Heart', false);
    try { await config.handler('config', runner.createCommandContext()); }
    finally { ui.input = originalInput; ui.confirm = originalConfirm; }
    // Pi 1.10.0's ExtensionInputComponent ignores the placeholder argument.
    // The title must expose the actual destination before the user presses Enter.
    for (const [i, target] of proposed.entries()) {
      const prompt = prompts[2 * i];
      assert.equal(prompt.placeholder, target);
      assert.ok(prompt.title.includes(target), 'directory prompt must display the suggested path without relying on placeholder rendering');
    }
    assert.equal(declined, true, 'both reference plans must reach a single explicit decline');
    assert.equal(prompts.length, 4);
    assert.equal(answers.length, 0, 'review reached the final confirmation');
    const review = dialogs.slice(firstDialog).filter(d => d.title.startsWith('Review setup plan'))
      .map(d => d.title.slice(d.title.indexOf('\n\n') + 2)).join('').replaceAll('\n', '');
    for (const target of proposed) assert.ok(review.includes(JSON.stringify(target)), 'review must show the exact proposed destination');
    assert.deepEqual(errors, []);
    assert.equal(notices.some(([, level]) => level === 'error'), false, JSON.stringify(notices));
    assert.equal(fs.existsSync(stable), false);
    assert.equal(fs.existsSync(path.join(agentDir, 'voice-bridge.json')), false);
    assert.equal(attempts, 0);
    console.log('PASS isolated Pi agent directory: both proposed destinations reviewed; declining creates no asset root, preference or child.');
  }
  // A trusted existing executable is sufficient for this deliberately static custom-path check.
  // --version is not a TTS adapter: this test proves configuration/save, NOT protocol compatibility.
  answers.push('TTS', 'Continue backend-only preparation', 'Custom compatible adapter', process.execPath, 'Edit', '["--version"]', 'Clear', true);
  await config.handler('config', runner.createCommandContext());
  assert.equal(answers.length, 0);
  const saved = JSON.parse(fs.readFileSync(path.join(agentDir, 'voice-bridge.json'), 'utf8'));
  assert.deepEqual(saved, { version: 1, values: { sttEnabled: false, ttsEnabled: true, ttsCommand: process.execPath, ttsArgs: ['--version'], ttsOptions: {} } });
  assert.equal(attempts, 0);
  assert.deepEqual(errors, []);
  assert.equal(notices.some(([, level]) => level === 'error'), false, JSON.stringify(notices));
  assert.ok(notices.some(([message]) => message.startsWith('Saved to ')));
  assert.deepEqual(config.getArgumentCompletions('doc'), [{ value: 'doctor', label: 'doctor' }]);
  const beforeDoctor = fs.readFileSync(path.join(agentDir, 'voice-bridge.json'));
  await config.handler('doctor', runner.createCommandContext());
  assert.deepEqual(fs.readFileSync(path.join(agentDir, 'voice-bridge.json')), beforeDoctor);
  assert.ok(dialogs.some(({ title }) => /VoiceBridge doctor|Saved preferences/.test(title)));
  assert.equal(attempts, 0);
  assert.deepEqual(errors, []);
  assert.equal(notices.some(([, level]) => level === 'error'), false, JSON.stringify(notices));
  // Exercise the installed host's actual input routing and editor cancellation without
  // constructing or rendering a TUI. This control must work without extension listeners.
  const { TuiBase } = await import(pathToFileURL(path.join(path.dirname(host.resolveHostDependency('@earendil-works/pi-tui', piRoot)), 'tui.js')).href);
  const { ExtensionEditorComponent } = await import(pathToFileURL(path.join(piRoot, 'dist/modes/interactive/components/extension-editor.js')).href);
  assert.equal(typeof TuiBase?.prototype?.handleTerminalInput, 'function');
  assert.equal(typeof ExtensionEditorComponent?.prototype?.handleInput, 'function');
  function dispatch(inputListeners, onCancel) {
    const editor = { onCancelCallback: onCancel, keybindings: { matches: () => false }, editor: { handleInput() { throw Error('Escape missed editor cancel binding'); } } };
    const tui = { consumeTerminalColorResponse: () => false, consumeTerminalColorSchemeReport: () => false,
      consumeCellSizeResponse: () => false, inputListeners, overlayStack: [],
      getVisibleOverlayFocusRestore: () => ({ status: 'none' }), requestImmediateRender() {},
      focusedComponent: { handleInput: data => ExtensionEditorComponent.prototype.handleInput.call(editor, data) } };
    TuiBase.prototype.handleTerminalInput.call(tui, '\x1b');
  }
  let controlCanceled = false;
  dispatch(new Set(), () => { controlCanceled = true; });
  assert.equal(controlCanceled, true, 'Installed host control must close editor on Escape');
  const originalUI = { select: ui.select, input: ui.input, editor: ui.editor, confirm: ui.confirm };
  let resolveEditor, editorResolved = false, configSettled = false, fixtureError, pending, observed;
  const noticeStart = notices.length;
  try {
    ui.select = async title => title === 'Voice modes' ? 'TTS' : title.startsWith('TTS-only reading scope') ? 'Continue backend-only preparation' : title.startsWith('TTS backend') ? 'Custom compatible adapter' : title.startsWith('TTS JSON argv') ? 'Edit' : undefined;
    ui.input = async () => '';
    ui.confirm = async () => { throw Error('Unexpected approval in Escape fixture'); };
    ui.editor = async (_title, prefill) => {
      try { assert.equal(typeof prefill, 'string'); } catch (error) { fixtureError = error; }
      return new Promise(resolve => { resolveEditor = value => { editorResolved = true; resolve(value); }; });
    };
    pending = config.handler('config', runner.createCommandContext()).then(() => { configSettled = true; }, error => { fixtureError = error; configSettled = true; });
    for (let i = 0; i < 20 && !resolveEditor && !configSettled; i++) await new Promise(resolve => setImmediate(resolve));
    assert.ok(resolveEditor, 'Escape fixture must open editor within bounded drains');
    dispatch(listeners, () => resolveEditor(undefined));
    for (let i = 0; i < 4; i++) await new Promise(resolve => setImmediate(resolve));
    observed = { controlCanceled, editorResolved, configSettled,
      setupSlotRetained: !!globalThis[Symbol.for('pi-voice-bridge.setup')],
      savedBytesUnchanged: fs.readFileSync(path.join(agentDir, 'voice-bridge.json')).equals(beforeDoctor), attempts,
      notices: notices.slice(noticeStart) };
  } finally {
    const manualFixtureClose = !!resolveEditor && !editorResolved;
    if (manualFixtureClose) resolveEditor(undefined);
    if (pending) await pending;
    Object.assign(ui, originalUI);
    console.log('ESCAPE_REGRESSION ' + JSON.stringify({ observed, cleanup: { manualFixtureClose, configSettled, setupSlotReleased: !globalThis[Symbol.for('pi-voice-bridge.setup')] }, fixtureError: fixtureError?.stack }));
  }
  if (fixtureError) throw fixtureError;
  assert.equal(observed.editorResolved, true, 'Single Escape must close the pending editor before cleanup');
  assert.equal(observed.configSettled, true, 'Single Escape must settle setup before cleanup');
  assert.equal(observed.setupSlotRetained, false, 'Single Escape must release setup ownership before cleanup');
  assert.equal(observed.savedBytesUnchanged, true);
  assert.equal(observed.attempts, 0);
  await runner.emit({ type: 'session_shutdown' });
  runner.invalidate('Smoke test finished');
  console.log('PASS real Pi DefaultResourceLoader + default extension entry + ExtensionRunner lifecycle: first-dialog cancellation writes nothing; approved existing custom TTS paths save the exact expected settings; in-session doctor opens read-only diagnostics without changing settings; one Escape closes the pending JSON editor and releases setup without saving; no child process.');
  console.log('NOT CHECKED native terminal rendering, real setup downloads/installers, inference or physical audio.');
} finally {
  childProcess.spawn = originalSpawn; syncBuiltinESMExports();
  if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
  fs.rmSync(temp, { recursive: true, force: true });
}
