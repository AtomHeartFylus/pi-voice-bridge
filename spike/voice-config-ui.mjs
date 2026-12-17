import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { validateBackend } from './backend-config.mjs';
import { suggestReferenceDirectory } from './voice-setup.mjs';

export const LABELS = Object.freeze({ stt: 'STT', tts: 'TTS', both: 'Both', existing: 'Existing reference', custom: 'Custom compatible adapter', install: 'Install reference', keep: 'Keep current', edit: 'Edit', clear: 'Clear', inherit: 'Inherit', sttEnglish: 'English', sttItalian: 'Italian', english: 'English (US) — Heart', italian: 'Italian — Nicola', backendOnly: 'Continue backend-only preparation', chooseMode: 'Choose another mode', cancel: 'Cancel' });
const WHISPER_PRESETS = Object.freeze({
  [LABELS.sttEnglish]: Object.freeze({ language: 'en' }),
  [LABELS.sttItalian]: Object.freeze({ language: 'it' }),
});
const KOKORO_PRESETS = Object.freeze({
  [LABELS.english]: Object.freeze({ language: 'en-us', voice: 'af_heart' }),
  [LABELS.italian]: Object.freeze({ language: 'it', voice: 'im_nicola' }),
});

export async function openVoiceConfig(ctx, { file, initial = {}, preview, planReference, executeReference, prepare, validate, save, checkReviewed, describeReviewed, onEditorState, speechContext = {}, signal }) {
  if (ctx.mode !== 'tui' || !ctx.hasUI) { ctx.ui?.notify('/voice-bridge config requires interactive TUI', 'error'); return; }
  const ui = ctx.ui, plans = [], patch = {}, decisions = {};
  const current = structuredClone(preview?.values ?? initial), sources = { ...preview?.sources };
  for (const [key, input] of Object.entries(preview?.inputs ?? {})) {
    if (input.available) current[key] = structuredClone(input.value);
    else delete current[key];
  }
  const check = () => { if (signal?.aborted) throw Error('Aborted'); };
  const call = async fn => { check(); const value = await fn(); check(); return value; };
  const select = async (title, choices) => {
    const value = await call(() => ui.select(title, choices, { signal }));
    if (value === undefined) throw null;
    if (!choices.includes(value)) throw Error('Invalid selection');
    return value;
  };
  const input = async (title, fallback, parse, editor = false) => {
    for (;;) {
      // Pi's input argument is a placeholder; only editor provides actual prefill.
      // editor has no AbortSignal option, so call() rechecks cancellation on return.
      const text = await call(async () => {
        if (!editor) return ui.input(title, fallback, { signal });
        onEditorState?.(true);
        try { return await ui.editor(title, fallback); }
        finally { onEditorState?.(false); }
      });
      if (text === undefined) throw null;
      try { return parse(text === '' ? fallback : text, text); }
      catch (error) { ui.notify(`Invalid ${title}: ${error.message}`, 'error'); }
    }
  };
  const abs = value => { if (!path.isAbsolute(value) || /[\x00-\x1f\x7f]/.test(value)) throw Error('absolute path required'); return value; };
  const json = key => value => {
    let parsed;
    try { parsed = JSON.parse(value); }
    catch { throw Error(key === 'ttsArgs' ? 'valid JSON argument array required; at most 32 strings, no control characters' : 'valid JSON options object required; at most 4096 UTF-8 bytes and five nested levels'); }
    return validateBackend(key, parsed);
  };
  const remember = (key, intent) => { decisions[key] = { intent, currentSource: sources[key] ?? (Object.hasOwn(initial, key) ? 'saved' : 'default') }; };
  const backendPath = async (key, title, parse = abs) => {
    const fallback = typeof current[key] === 'string' ? current[key] : '';
    const result = await input(`${title}${fallback ? ' (blank keeps current)' : ''}`, fallback, (value, raw) => ({ value: parse(value), keep: raw === '' && !!fallback }));
    if (!result.keep) { patch[key] = result.value; remember(key, LABELS.edit); }
    else remember(key, LABELS.keep);
    return result.value;
  };
  const jsonDecision = async (key, sameBackend, reference = false) => {
    const presets = reference ? (key === 'sttOptions' ? WHISPER_PRESETS : KOKORO_PRESETS) : {};
    const hint = reference ? (key === 'sttOptions' ? ' (Whisper language presets)' : ' (Kokoro language/voice presets)') : '';
    const label = key === 'ttsArgs' ? 'TTS JSON argv' : `${key.startsWith('stt') ? 'STT' : 'TTS'} JSON options${hint}`;
    const choices = [...(sameBackend ? [LABELS.keep] : []), ...Object.keys(presets), LABELS.edit, LABELS.clear, LABELS.inherit];
    const intent = await select(`${label} — explicit intent; visible, not credential storage. Inherit removes the saved override and may expose an environment value.${sameBackend ? '' : ' Backend changed: choose the new inputs explicitly.'}`, choices);
    remember(key, intent);
    if (intent === LABELS.keep) return;
    if (Object.hasOwn(presets, intent)) { patch[key] = { ...presets[intent] }; return; }
    if (intent === LABELS.inherit) { patch[key] = null; return; }
    if (intent === LABELS.clear) { patch[key] = key === 'ttsArgs' ? [] : {}; return; }
    const known = preview?.values !== null || preview?.inputs?.[key]?.available === true || Object.hasOwn(initial, key) || sources[key] !== 'environment';
    const fallback = known ? JSON.stringify(current[key] ?? (key === 'ttsArgs' ? [] : {})) : '';
    patch[key] = await input(known ? `${label} (blank keeps the reviewed value; Clear is separate)` : `${label} (current value unavailable; enter replacement JSON or cancel)`, fallback, json(key), true);
  };
  const referenceArguments = async () => {
    if (current.ttsArgs === undefined && initial.ttsArgs === undefined) { remember('ttsArgs', LABELS.keep); return; }
    await select('Reference TTS uses built-in arguments. Inherit removes the saved argv override; environment argv may still prevent reference setup.', [LABELS.inherit]);
    patch.ttsArgs = null; remember('ttsArgs', LABELS.inherit);
  };
  try {
    check();
    if (preview && preview.values === null) ui.notify('Effective backend preview unavailable. Readable saved preferences are preserved; choose corrective inputs before review.', 'warning');
    let mode;
    for (;;) {
      mode = await select('Voice modes', [LABELS.stt, LABELS.tts, LABELS.both]);
      if (mode !== LABELS.tts) break;
      const activeReader = speechContext.runtimeAvailable === true && speechContext.activeReader === true && speechContext.activeTts === true;
      const selection = speechContext.readerSelected === true ? '; process selected' : speechContext.readerSelected === false ? '; process not selected' : '';
      const snapshot = speechContext.runtimeAvailable !== true ? 'Snapshot: active runtime unavailable.' : activeReader ? 'Snapshot: final reader enabled with active TTS.' : `Snapshot: final reader not active${selection}.`;
      const pending = speechContext.runtimeAvailable === true && typeof speechContext.desiredReader === 'boolean' && speechContext.desiredReader !== speechContext.activeReader;
      const inactive = speechContext.runtimeAvailable !== true || speechContext.activeTts !== true;
      const notice = [
        'TTS-only reading scope',
        'Backend setup alone does not read ordinary Pi typed replies.',
        'Finals are read only with finalReaderEnabled=true, TTS, and a Pi',
        'process launched/restarted with --voice-reader on; saved ON',
        'plus /reload cannot select it. Legacy readerEnabled is inert.',
        'Reader/control/auto-send preferences are not changed.',
        snapshot,
        ...(pending && inactive ? ['Reader differs; TTS/runtime off: preference reload pending.'] : pending ? ['Saved/desired final reader differs; preference reload pending.'] : inactive ? ['TTS/runtime not active; saved changes need explicit reload.'] : []),
      ].join('\n');
      const intent = await select(notice, [LABELS.backendOnly, LABELS.chooseMode, LABELS.cancel]);
      if (intent === LABELS.backendOnly) break;
      if (intent === LABELS.cancel) throw null;
    }
    patch.sttEnabled = mode !== LABELS.tts; patch.ttsEnabled = mode !== LABELS.stt;
    for (const kind of ['stt', 'tts']) {
      if (!patch[`${kind}Enabled`]) continue;
      const choice = await select(`${kind.toUpperCase()} backend — reference ${kind === 'tts' ? 'Kokoro' : 'Whisper'} offers English/Italian presets and advanced options`, [LABELS.existing, LABELS.custom, LABELS.install]);
      let sameBackend = false;
      if (choice === LABELS.install) {
        const suggestion = suggestReferenceDirectory(kind, file);
        // Pi 1.10.0 accepts a placeholder but its interactive input does not render it.
        const prompt = `${kind} new absolute directory` + (suggestion ? ` — leave blank to use:\n${suggestion}` : '');
        const directory = await input(prompt, suggestion ?? '', abs);
        const extra = kind === 'stt' ? { npmCli: await input('Absolute npm-cli.js', path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'), abs) } : { python: await input('Trusted Python 3.13 x64 executable', '', abs) };
        const plan = await call(() => planReference({ kind, directory, ...extra, ...(path.resolve(directory) === suggestion ? { settingsFile: file } : {}) }));
        plans.push(plan); Object.assign(patch, plan.patch);
        if (kind === 'stt') patch.sttAdapter = null;
        else { patch.ttsCommand = null; await referenceArguments(); }
      } else if (kind === 'stt') {
        const runtime = await backendPath('sttRuntime', 'Recorder runtime absolute path');
        if (choice === LABELS.existing) {
          const models = await backendPath('sttModels', 'Models absolute path'); patch.sttAdapter = null;
          sameBackend = !current.sttAdapter && runtime === current.sttRuntime && models === current.sttModels;
        } else {
          const adapter = await backendPath('sttAdapter', 'STT adapter module absolute path', value => validateBackend('sttAdapter', value));
          sameBackend = adapter === current.sttAdapter && runtime === current.sttRuntime;
        }
      } else if (choice === LABELS.existing) {
        const root = await backendPath('kokoroDir', 'Kokoro root absolute path');
        const python = await backendPath('python', 'Python executable absolute path'); patch.ttsCommand = null;
        sameBackend = !current.ttsCommand && root === current.kokoroDir && python === current.python;
        await referenceArguments();
      } else {
        const command = await backendPath('ttsCommand', 'TTS executable absolute path', value => validateBackend('ttsCommand', value));
        sameBackend = command === current.ttsCommand;
        await jsonDecision('ttsArgs', sameBackend);
        if (Object.hasOwn(patch, 'ttsArgs') && !isDeepStrictEqual(patch.ttsArgs, current.ttsArgs)) sameBackend = false;
      }
      await jsonDecision(`${kind}Options`, sameBackend, choice !== LABELS.custom);
    }
    const effective = await call(() => prepare({ ...patch }));
    const resolved = describeReviewed ? await call(() => describeReviewed({ ...patch })) : { values: effective, sources: {} };
    const reviewed = Object.fromEntries(Object.entries(decisions).map(([key, decision]) => {
      let value = resolved.values[key];
      let present = Object.hasOwn(resolved.values, key) && value !== undefined && value !== null;
      // Partial previews may omit unchanged fields. A removed
      // override must never fall back to the value it explicitly removed.
      if (!describeReviewed && !present && decision.intent === LABELS.keep && current[key] !== undefined) { value = current[key]; present = true; }
      const explicit = Object.hasOwn(patch, key) && patch[key] !== null;
      const resolvedSource = resolved.sources[key] ?? (explicit ? 'saved' : decision.intent === LABELS.inherit ? (present ? 'inherited (environment/default)' : 'default') : decision.currentSource);
      return [key, { ...decision, resolvedSource, state: present ? 'configured' : 'unset/default', ...(present ? { value } : {}) }];
    }));
    const summary = [
      `USER scope, all projects: ${file}`,
      `Settings changes (Keep omits a field; Clear and Inherit are different):\n${JSON.stringify(patch, null, 2)}`,
      `Reviewed resolved inputs and provenance:\n${JSON.stringify(reviewed, null, 2)}`,
      ...plans.map(plan => `Reference ${plan.kind.toUpperCase()} plan:\n${typeof plan.summary === 'string' ? plan.summary : JSON.stringify(plan.summary, null, 2)}`),
      'Adapters are trusted code. Custom backends may use remote services. Options are visible: do not put secrets in them. Existing installs install nothing.',
      'Static validation only; no microphone or playback test. JSON preferences require explicit reload; code changes require a new Pi process. Use F6 or /voice deliberately when ready.',
    ].join('\n\n');
    const lines = summary.split('\n').flatMap(line => {
      const characters = [...line], wrapped = [];
      for (let offset = 0; offset < characters.length; offset += 64) wrapped.push(characters.slice(offset, offset + 64).join(''));
      return wrapped.length ? wrapped : [''];
    });
    const pages = [];
    for (let offset = 0; offset < lines.length; offset += 8) pages.push(lines.slice(offset, offset + 8).join('\n'));
    for (let index = 0; index < pages.length;) {
      const choice = await call(() => ui.select(`Review setup plan — ${index + 1}/${pages.length}\n\n${pages[index]}`, index ? ['Continue', 'Back', 'Cancel'] : ['Continue', 'Cancel'], { signal }));
      if (choice === undefined || choice === 'Cancel') return;
      if (choice === 'Back' && index > 0) index--;
      else if (choice === 'Continue') index++;
      else throw Error('Invalid plan review selection');
    }
    const approval = `USER scope, all projects: ${file}\n${plans.length} reference installation plan(s); ${Object.keys(patch).length} settings changes.\nApply the complete plan reviewed above? No audio test. Saved modes and paths require explicit preference reload.`;
    if (await call(() => ui.confirm('Approve all writes, downloads and processes?', approval, { signal })) !== true) return;
    await call(() => checkReviewed?.({ ...patch }));
    for (const plan of plans) await call(() => executeReference(plan, { approved: true, signal, onProgress: progress => ui.notify(String(progress), 'info') }));
    const desired = await call(() => prepare({ ...patch }));
    const result = await call(() => validate(desired, { signal }));
    if (!result.ok) throw Error(`Static validation failed: ${JSON.stringify(result.errors)}`);
    if (result.notes?.length) { check(); ui.notify(`Static validation: ${result.notes.join('; ')}`, 'info'); }
    const saved = await call(() => save({ ...patch }));
    ui.notify(`Saved to ${file}; reload JSON preferences explicitly; code updates require a new Pi process. Not an inference or hardware readiness test.`, 'info');
    return saved;
  } catch (error) {
    if (error === null) return;
    ui.notify(`Voice configuration failed: ${error?.message ?? String(error)}. Partial installation files may remain in ${plans.map(plan => plan.directory).join(', ') || 'no directories'}. Settings were not saved unless save completed.`, 'error');
  }
}
