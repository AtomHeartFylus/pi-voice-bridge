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
  // A replay may target an older archive. Assert the new hint only for a
  // source checkout with missing defaults, not an external package or runtime.
  if (!process.env.PI_VOICE_TEST_PACKAGE && !process.env.PI_VOICE_STT_MODELS && !process.env.PI_VOICE_STT_ADAPTER &&
      process.platform === 'win32' && path.parse(packageDirectory).root.toLowerCase() === path.parse(process.env.SystemRoot ?? '').root.toLowerCase() &&
      !fs.lstatSync(path.join(packageDirectory, '.cache'), { throwIfNoEntry: false })) {
    assert.equal(notices.filter(([text]) => text.includes('/voice-bridge config')).length, 1);
    assert.equal(attempts, 0);
    assert.equal(fs.existsSync(path.join(agentDir, 'voice-bridge.json')), false);
  }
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
