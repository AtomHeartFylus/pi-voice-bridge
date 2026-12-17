import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { validateBackend } from './backend-config.mjs';

const fields = [
  { key: 'sttEnabled', label: 'Voice input permission', kind: 'bool', group: 'input', help: 'Allow F6 / F7 dictation. ON does not open the microphone.' },
  { key: 'autoSend', label: 'Send dictated messages automatically', kind: 'bool', group: 'input', immediate: true, help: 'OFF: review and edit an unsent draft, then press Enter. ON: send eligible dictation to Pi without reviewing it first.' },
  { key: 'maxSeconds', label: 'Recording time limit', kind: 'number', group: 'input', immediate: true, help: 'Maximum length of a capture, from 1 to 300 seconds. F7 can finish it sooner.' },
  { key: 'ttsEnabled', label: 'Spoken reply permission', kind: 'bool', group: 'speech', help: 'Allow speech for replies attributed to your voice messages. This alone does not read replies to ordinary typed messages.' },
  { key: 'finalReaderEnabled', label: 'Read other assistant replies', kind: 'bool', group: 'speech', help: 'Optional reader: read all eligible assistant finals in the current session/branch, including replies to typed messages. Needs spoken reply permission (TTS) too.\nThis user-wide permission is not automatic reading: launch/restart the intended Pi process with --voice-reader on. Saved ON + /reload cannot select an unflagged process; saved OFF always wins. Legacy readerEnabled never enables it.' },
  { key: 'busySteering', label: 'Dictate while Pi is working', kind: 'bool', group: 'optional', help: 'Allow optional busy steering: dictate an instruction while Pi is already working. OFF keeps ordinary idle-only dictation.' },
  { key: 'remoteControlEnabled', label: 'Windows remote-control permission', kind: 'bool', group: 'optional', help: 'Allow optional Windows shortcuts to target the explicitly selected Pi process.\nLaunch/restart that process with --voice-control on as well. Saved ON alone starts no receiver; saved OFF always wins.' },
  { key: 'sttRuntime', label: 'STT runtime folder', kind: 'path', group: 'stt', help: 'Reference speech-to-text runtime folder. Use an absolute folder path.' },
  { key: 'sttModels', label: 'STT models folder', kind: 'path', group: 'stt', help: 'Reference speech-to-text model folder. Use an absolute folder path.' },
  { key: 'sttAdapter', label: 'STT adapter file', kind: 'path', group: 'stt', help: 'Trusted custom speech-to-text adapter module. Use an absolute file path; adapters run with your permissions.' },
  { key: 'sttOptions', label: 'STT options', kind: 'json', group: 'stt', help: 'Backend-specific speech-to-text options as a JSON object, for example {"language":"en"}.' },
  { key: 'kokoroDir', label: 'Kokoro folder', kind: 'path', group: 'tts', help: 'Reference Kokoro backend folder. Use an absolute folder path; other TTS backends need not use Kokoro.' },
  { key: 'python', label: 'Python executable', kind: 'path', group: 'tts', help: 'Python executable for backends that use it, such as reference Kokoro. Use an absolute file path.' },
  { key: 'ttsCommand', label: 'TTS command', kind: 'path', group: 'tts', help: 'Trusted custom text-to-speech executable. Use an absolute file path; it runs with your permissions.' },
  { key: 'ttsArgs', label: 'TTS arguments', kind: 'json', group: 'tts', help: 'Custom text-to-speech command arguments as a JSON array of strings. Enabling speech with custom arguments also requires a TTS command.' },
  { key: 'ttsOptions', label: 'TTS options', kind: 'json', group: 'tts', help: 'Backend-specific text-to-speech options as a JSON object, for example {"language":"en"}.' },
  { key: 'controlHost', label: 'Remote-control executable', kind: 'path', group: 'control', help: 'Optional Windows remote-control host executable. Use an absolute file path.' },
];
const groups = [
  { id: 'input', label: 'Voice input', note: 'Dictation, draft review and recording limit' },
  { id: 'speech', label: 'Spoken replies', note: 'Voice replies and the optional reader' },
  { id: 'optional', label: 'Optional workflows', note: 'Busy dictation and Windows remote control' },
];
const backendGroups = [
  { id: 'stt', label: 'Speech-to-text (STT)' },
  { id: 'tts', label: 'Text-to-speech (TTS)' },
  { id: 'control', label: 'Remote control' },
];
const LEGACY_KEYS = ['readerEnabled', 'orchestratorEnabled'];
const fieldNames = new Set(fields.map(field => field.key));
const labelFor = key => fields.find(field => field.key === key)?.label ?? ({ configuration: 'Configuration needs review', 'runtime disabled': 'Voice runtime is not active' })[key] ?? 'Other voice preferences';
// Per-process selection is separate from the saved permission: only the raw launch flag selects a process.
const PROCESS_SELECTION = { finalReaderEnabled: { selector: 'reader', flag: '--voice-reader on' }, remoteControlEnabled: { selector: 'control', flag: '--voice-control on' } };
const RELOAD_ONLY = 'Requires /reload or a restart; saving applies nothing in this process.';
const timing = (field, savedInactive, reviewed, running = true) => !running ? RELOAD_ONLY : !field.immediate ? 'Requires /reload; saving alone does not activate this change or stop an active operation.'
  : reviewed ? 'Saving this reviewed choice applies it to the next capture; no reload needed.'
    : savedInactive ? 'Saved preference is not active. Re-select it and save for the next capture, or run /reload.'
      : 'Only an explicitly reviewed and saved choice applies to the next capture without reload.';
const valueText = (field, value) => value === undefined ? 'Not configured' : typeof value === 'boolean' ? (value ? 'ON' : 'OFF') : field.kind === 'number' ? `${value} s` : JSON.stringify(value);
const compactValue = (field, value) => value === undefined ? 'Not configured' : field.kind === 'path' ? 'Path set' : field.kind === 'json' ? (Array.isArray(value) ? `${value.length} arguments` : `${Object.keys(value).length} options`) : valueText(field, value);
function saveFailure(error) {
  const message = error instanceof Error ? error.message : '';
  if (error?.code === 'EEXIST') return ['Settings write is locked or an exclusive file already exists', 'Stop all participating writers and preserve the data before manual lock recovery; never remove an unconfirmed lock.'];
  if (['EPERM', 'EACCES'].includes(error?.code)) return ['Permission denied writing settings', 'Review file access permissions and ownership before retrying.'];
  if (['VOICE_SETTINGS_FORMAT', 'VOICE_SETTINGS_SCHEMA'].includes(error?.code)) return ['Invalid saved settings', 'Preserve and correct the file, then close and reopen settings.'];
  if (message.startsWith('Session changed:')) return ['Session changed', 'Reopen settings in the intended session.'];
  if (message.startsWith('Settings changed since preview')) return ['Settings changed since preview', 'Close and reopen settings, then explicitly reapply the draft values.'];
  if (/^(invalid|unknown setting|ttsArgs requires|--voice-)/i.test(message)) return ['Invalid configuration', 'Review the selected fields and backend relationships before retrying.'];
  return ['Unable to complete the settings save', 'Inspect the saved preferences and access permissions before retrying.'];
}

/** UI only: the caller owns validation, persistence and application of changes. */
export async function openVoiceSettings(ctx, { file, active, saved, preview, captureStartup, save, process: runtime = {} }) {
  if (ctx.mode !== 'tui' || !ctx.hasUI) {
    ctx.ui?.notify('/voice-settings requires interactive TUI', 'error');
    return;
  }
  const draft = {};
  const running = runtime.running !== false;
  // For reader/control, "in use" needs both the permission and this process's launch flag, so state both together.
  const selectionText = field => {
    const spec = PROCESS_SELECTION[field.key];
    if (!running || !spec || typeof runtime[spec.selector] !== 'boolean') return '';
    const permission = typeof active[field.key] === 'boolean' ? valueText(field, active[field.key]) : 'unknown';
    return runtime[spec.selector]
      ? `permission ${permission}; this Pi process is selected with ${spec.flag}${active[field.key] === true ? '.' : ', but the permission blocks it.'}`
      : `permission ${permission}; this Pi process is not selected (restart Pi with ${spec.flag}).`;
  };
  // Startup value of one field with the current draft. Capture fields fall back to their flag-only value when the full
  // configuration preview fails; anything else still throws.
  const startupValue = key => {
    try {
      if (typeof preview !== 'function') throw Error('preview unavailable');
      return preview({ ...draft, [key]: null })[key];
    } catch (error) {
      if (!['autoSend', 'maxSeconds'].includes(key) || typeof captureStartup !== 'function') throw error;
      const value = captureStartup(key);
      if (value === undefined) throw error;
      return value;
    }
  };
  // 'on', 'off' or 'unknown'. Unknown is reported as a possible automatic send, never as OFF.
  const autoSendOutlook = () => {
    if (draft.autoSend === true) return 'on';
    if (draft.autoSend !== null) return 'off';
    try { const value = startupValue('autoSend'); return value === true ? 'on' : value === false ? 'off' : 'unknown'; } catch { return 'unknown'; }
  };
  const changedFields = () => fields.filter(field => Object.hasOwn(draft, field.key));
  // The caller resolves the preview with the same bootstrap inputs as saving, without effects.
  const startupText = (field, full = false) => {
    try {
      if (typeof preview !== 'function' && typeof captureStartup !== 'function') return 'Startup: unavailable';
      const value = startupValue(field.key);
      return `Startup: ${value === undefined ? 'not set' : (full ? valueText(field, value) : compactValue(field, value))}`;
    } catch { return 'Startup: unavailable (configuration needs review)'; }
  };
  const draftText = (field, full = false) => draft[field.key] === null ? startupText(field, full) : (full ? valueText(field, draft[field.key]) : compactValue(field, draft[field.key]));
  const rowFor = field => {
    const { key } = field;
    if (Object.hasOwn(draft, key)) return `${field.label} | ${draftText(field)} (unsaved)`;
    if (Object.hasOwn(saved, key) && !isDeepStrictEqual(saved[key], active[key])) return `${field.label} | ${compactValue(field, saved[key])} (saved; not active)`;
    return `${field.label} | ${running ? compactValue(field, active[key]) : 'Not active'}`;
  };
  async function editField(field) {
    const { key, kind, label } = field;
    const title = `${label}\n${field.help}\n${timing(field, Object.hasOwn(saved, key) && !isDeepStrictEqual(saved[key], active[key]), Object.hasOwn(draft, key), running)}\n${running ? '' : 'The voice runtime is not active in this process; no setting is in use here. Fix the configuration, then run /reload or restart Pi.\n'}In use now: ${running ? selectionText(field) || valueText(field, active[key]) : 'Not active'}\nSaved preference: ${Object.hasOwn(saved, key) ? valueText(field, saved[key]) : 'Use startup value (CLI / environment / default)'}${Object.hasOwn(draft, key) ? `\nUnsaved change: ${draftText(field, true)}` : ''}\nUse startup value removes the saved override${kind === 'bool' ? '; it may restore an ON value.' : '.'}\n${startupText(field, true)}\n${kind === 'json' ? 'Options and arguments are visible here; not credential storage.\n' : ''}Setting key: ${key}`;
    const choice = await ctx.ui.select(title, kind === 'bool' ? ['ON', 'OFF', 'Use startup value', 'Back'] : ['Edit value', 'Use startup value', 'Back']);
    let value;
    if (choice === 'Use startup value') value = null;
    else if (kind === 'bool' && ['ON', 'OFF'].includes(choice)) value = choice === 'ON';
    else if (kind !== 'bool' && choice === 'Edit value') {
      const input = await ctx.ui.input(`${label} — blank keeps your value; Esc goes back`, kind === 'number' ? '1–300 seconds' : kind === 'json' ? (key === 'ttsArgs' ? 'JSON array of strings' : 'JSON object') : 'Absolute path');
      if (input === undefined || input === '') return;
      if (kind === 'number' && /^\d+$/.test(input) && Number(input) >= 1 && Number(input) <= 300) value = Number(input);
      else if (kind === 'path' && input.trim() && (path.win32.isAbsolute(input) || path.posix.isAbsolute(input))) value = input;
      else if (kind === 'json') {
        try { value = validateBackend(key, JSON.parse(input)); }
        catch { ctx.ui.notify(`Invalid ${label}: enter ${key === 'ttsArgs' ? 'a JSON array of strings' : 'a JSON object'} within the backend limits.`, 'error'); return; }
      } else {
        ctx.ui.notify(`Invalid ${label}: enter ${kind === 'number' ? 'a whole number from 1 to 300' : 'a nonempty absolute path'}.`, 'error');
        return;
      }
    } else return;
    // Re-selecting a saved but inactive capture choice explicitly requests its application.
    const applySaved = field.immediate && value !== null && !isDeepStrictEqual(active[key], value);
    if ((value === null && !Object.hasOwn(saved, key)) || (value !== null && isDeepStrictEqual(saved[key], value) && !applySaved)) delete draft[key];
    else draft[key] = value;
  }
  async function openGroup(group) {
    const members = fields.filter(field => field.group === group.id);
    for (;;) {
      const rows = members.map(rowFor);
      const selection = await ctx.ui.select(`${group.label}\nChoose a setting for its explanation and values. Changes stay unsaved until Review and save.`, [...rows, 'Back']);
      if (selection === undefined || selection === 'Back') return;
      const index = rows.indexOf(selection);
      if (index >= 0) await editField(members[index]);
    }
  }
  async function openBackends() {
    for (;;) {
      const selection = await ctx.ui.select('Advanced backends\nFor guided setup, close settings and run /voice-bridge config.\nManual edits do not install engines, record or play audio.', [...backendGroups.map(group => group.label), 'Back']);
      if (selection === undefined || selection === 'Back') return;
      const group = backendGroups.find(group => group.label === selection);
      if (group) await openGroup(group);
    }
  }
  for (;;) {
    const rows = groups.map(group => `${group.label} | ${group.note}`);
    const selection = await ctx.ui.select(`Voice settings\nShared across projects using this Pi agent directory.\n${changedFields().length ? `${changedFields().length} unsaved change(s). Review before saving.` : 'Nothing changes until you save. Opening settings starts no audio.'}`, [...rows, 'Advanced backends', 'About these settings', 'Review and save', 'Cancel']);
    if (selection === undefined || selection === 'Cancel') return;
    const groupIndex = rows.indexOf(selection);
    if (groupIndex >= 0) { await openGroup(groups[groupIndex]); continue; }
    if (selection === 'Advanced backends') { await openBackends(); continue; }
    if (selection === 'About these settings') {
      const legacy = LEGACY_KEYS.filter(key => Object.hasOwn(saved, key));
      await ctx.ui.select(`About voice settings\nUSER scope: saved choices affect current and future Pi sessions using this agent directory.\n${file}\nSaved preferences override CLI / environment bootstrap values. Use startup value removes an override, not necessarily OFF.\nIn use now means configured permission/value, not running hardware. Saved OFF is not a stop-now action.\nOnly capture choices explicitly saved here activate for the next capture without reload; other saved changes require explicit /reload.\n.mjs code updates: start a new Pi process; /reload does not guarantee fresh code.\nOptions and arguments are not credential storage.${legacy.length ? `\nStored legacy ${legacy.join('/')}: inert, kept as-is; never enables reading or control.` : ''}`, ['Back']);
      continue;
    }
    if (selection !== 'Review and save') continue;
    for (;;) {
      const changes = changedFields();
      if (!changes.length) { ctx.ui.notify('No changes to save.', 'info'); break; }
      const reviewRows = changes.map(field => {
        const applySaved = running && field.immediate && isDeepStrictEqual(saved[field.key], draft[field.key]) && !isDeepStrictEqual(active[field.key], draft[field.key]);
        const before = applySaved ? compactValue(field, active[field.key]) : Object.hasOwn(saved, field.key) ? compactValue(field, saved[field.key]) : 'Startup value';
        return `${field.label} | ${before} -> ${draftText(field)}; ${applySaved ? 'apply saved choice; next capture' : running && field.immediate ? 'next capture' : 'reload needed'}`;
      });
      const selection = await ctx.ui.select(`Review ${changes.length} change(s) — not saved yet\nShared across projects using this Pi agent directory. Select a change to inspect its full values.\nSaving does not reload, stop an active operation, record or play audio.${running ? '' : '\nThe voice runtime is not active in this process; saving applies nothing until /reload or restart.'}${(outlook => outlook === 'on' ? `\nAutomatic sending ON: ${running ? 'the' : 'after /reload or restart, the'} next capture will be sent automatically, without reviewing it first.`
        : outlook === 'unknown' ? '\nAutomatic sending may be ON: its startup value could not be determined, so the next capture may be submitted without review.' : '')(autoSendOutlook())}${[true, null].includes(draft.finalReaderEnabled) ? '\nReader also needs TTS and Pi launched/restarted with --voice-reader on.' : ''}${[true, null].includes(draft.remoteControlEnabled) ? '\nRemote control also needs Pi launched/restarted with --voice-control on.' : ''}`, [...reviewRows, 'Save changes', 'Back']);
      if (selection === undefined || selection === 'Back') break;
      const index = reviewRows.indexOf(selection);
      if (index >= 0) { await editField(changes[index]); continue; }
      if (selection !== 'Save changes') continue;
      try {
        const result = await save({ ...draft });
        const pending = (Array.isArray(result.pendingReload) ? result.pendingReload : (result.pendingReload ? ['configuration'] : [])).filter(key => fieldNames.has(key) || ['configuration', 'runtime disabled'].includes(key));
        const mode = key => typeof result.active?.[key] === 'boolean' ? (result.active[key] ? 'ON' : 'OFF') : 'unknown';
        const requirements = [];
        const enabledAfterSave = key => {
          if (typeof result.saved?.[key] === 'boolean') return result.saved[key];
          if (typeof draft[key] === 'boolean') return draft[key];
          try { return preview?.({ ...draft, [key]: null })?.[key]; } catch { return undefined; }
        };
        if (pending.includes('finalReaderEnabled') || [true, null].includes(draft.finalReaderEnabled)) {
          if (enabledAfterSave('finalReaderEnabled') === true) requirements.push('The reader also requires this Pi process to have been launched with --voice-reader on and TTS enabled; saved permission alone cannot select it.');
        }
        if (pending.includes('remoteControlEnabled') || [true, null].includes(draft.remoteControlEnabled)) {
          if (enabledAfterSave('remoteControlEnabled') === true) requirements.push('Remote control also requires this Pi process to have been launched with --voice-control on; saved permission alone cannot select it.');
        }
        ctx.ui.notify(`Saved to ${file}. Changed: ${changes.map(field => field.label).join(', ')}. Active permissions: voice input ${mode('sttEnabled')}, spoken replies ${mode('ttsEnabled')}.${pending.length ? ` Preference reload required: ${pending.map(labelFor).join(', ')}. Nothing was reloaded automatically. Code updates need a new Pi process.` : running ? ' No reload required; capture preferences apply to the next capture.' : ''}${running ? '' : ' The voice runtime is not active in this process; run /reload or restart Pi after fixing the configuration.'}${requirements.length ? ` ${requirements.join(' ')}` : ''}`, 'info');
        return result;
      } catch (error) {
        const [summary, guidance] = saveFailure(error);
        ctx.ui.notify(`Save failed: ${summary}. Draft retained. ${guidance}`, 'error');
      }
    }
  }
}
