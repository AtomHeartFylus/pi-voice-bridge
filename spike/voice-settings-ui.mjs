import path from 'node:path';
import { validateBackend } from './backend-config.mjs';

const fields = [
  ['sttEnabled', 'bool', 'STT permission; does not open microphone; reload required'],
  ['autoSend', 'bool', 'next capture only'],
  ['maxSeconds', 'number', '1–300 seconds; next capture only'],
  ['remoteControlEnabled', 'bool', 'Windows remote-control permission for this user; a process also needs --voice-control on to bind a receiver; OFF always wins; reload required'],
  ['ttsEnabled', 'bool', 'TTS permission, not automatic reader; reload required'],
  ['finalReaderEnabled', 'bool', 'USER-scope permission, not automatic reading: ALL assistant finals are read aloud only in a Pi process launched/restarted with --voice-reader on (saved ON + /reload cannot select it); deliberate opt-in, needs TTS; OFF always wins; backend setup and legacy readerEnabled never enable it; reload required'],
  ['busySteering', 'bool', 'reload required'],
  ...['sttRuntime', 'sttModels', 'kokoroDir', 'python', 'controlHost', 'sttAdapter', 'ttsCommand'].map(k => [k, 'path', 'absolute path; reload required']),
  ...['ttsArgs', 'sttOptions', 'ttsOptions'].map(k => [k, 'json', 'JSON array or object; reload required']),
];
const LEGACY_KEYS = ['readerEnabled', 'orchestratorEnabled'];
const show = value => value === undefined ? 'INHERIT' : JSON.stringify(value);
const fieldNames = new Set(fields.map(([key]) => key));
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
export async function openVoiceSettings(ctx, { file, active, saved, save }) {
  if (ctx.mode !== 'tui' || !ctx.hasUI) {
    ctx.ui?.notify('/voice-settings requires interactive TUI', 'error');
    return;
  }
  const draft = {};
  for (;;) {
    const rows = fields.map(([key, , note]) => `${key} | active: ${show(active[key])} | stored: ${show(saved[key])} | draft: ${Object.hasOwn(draft, key) ? (draft[key] === null ? 'INHERIT' : show(draft[key])) : '—'} | ${note}`);
    const legacy = LEGACY_KEYS.filter(key => Object.hasOwn(saved, key));
    const selection = await ctx.ui.select(`Voice settings — USER scope, all projects\n${file}\nSaved values apply to current and future Pi sessions of this user (modes after reload).\n${legacy.length ? `Stored legacy ${legacy.join('/')}: inert, kept as-is, never enables final reading or control.\n` : ''}JSON preferences: explicit reload required for modes and paths.\nOptions and argv are visible here; not credential storage.\n.mjs code updates: start a new Pi process; /reload does not guarantee fresh code.`, [...rows, 'Save', 'Cancel']);
    if (selection === undefined || selection === 'Cancel') return;
    if (selection === 'Save') {
      if (!Object.keys(draft).length) return;
      try {
        const result = await save({ ...draft });
        const pending = (Array.isArray(result.pendingReload) ? result.pendingReload : (result.pendingReload ? ['configuration'] : [])).filter(key => fieldNames.has(key) || ['configuration', 'runtime disabled'].includes(key));
        const mode = key => typeof result.active?.[key] === 'boolean' ? (result.active[key] ? 'on' : 'off') : 'unknown';
        ctx.ui.notify(`Saved to ${file}. Changed: ${Object.keys(draft).join(', ')}. Active modes: STT ${mode('sttEnabled')}, TTS ${mode('ttsEnabled')}.${pending.length ? ` JSON preference reload required: ${pending.join(', ')}; no automatic action. .mjs code changes require a new Pi process.` : ' No reload required.'}`, 'info');
        return result;
      } catch (error) {
        const [summary, guidance] = saveFailure(error);
        ctx.ui.notify(`Save failed: ${summary}. Draft retained. ${guidance}`, 'error');
      }
      continue;
    }
    const index = rows.indexOf(selection);
    if (index < 0) continue;
    const [key, kind] = fields[index];
    let value;
    if (kind === 'bool') {
      const choice = await ctx.ui.select(key, ['ON', 'OFF', 'INHERIT']);
      if (choice === undefined) continue;
      if (!['ON', 'OFF', 'INHERIT'].includes(choice)) continue;
      value = choice === 'INHERIT' ? null : choice === 'ON';
    } else {
      const input = await ctx.ui.input(`${key}: empty = INHERIT; Esc = cancel`, kind === 'number' ? '1–300' : kind === 'json' ? 'JSON array or object' : 'absolute path');
      if (input === undefined) continue;
      if (input === '') value = null;
      else if (kind === 'number' && /^\d+$/.test(input) && Number(input) >= 1 && Number(input) <= 300) value = Number(input);
      else if (kind === 'path' && (path.win32.isAbsolute(input) || path.posix.isAbsolute(input))) value = input;
      else if (kind === 'json') { try { value = validateBackend(key, JSON.parse(input)); } catch { ctx.ui.notify(`Invalid ${key}`, 'error'); continue; } }
      else { ctx.ui.notify(`Invalid ${key}`, 'error'); continue; }
    }
    // Returning to the originally stored state is not a change.
    if ((value === null && !Object.hasOwn(saved, key)) || (value !== null && JSON.stringify(saved[key]) === JSON.stringify(value))) delete draft[key];
    else draft[key] = value;
  }
}
