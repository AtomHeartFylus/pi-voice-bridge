// Presentation only: no persistence, activation or resource checks.
const FIELDS = ['sttEnabled', 'ttsEnabled', 'autoSend', 'maxSeconds', 'remoteControlEnabled', 'finalReaderEnabled', 'busySteering', 'sttRuntime', 'sttModels', 'kokoroDir', 'python', 'controlHost', 'sttAdapter', 'ttsCommand', 'ttsArgs', 'sttOptions', 'ttsOptions'];
const LEGACY_INERT = ['readerEnabled', 'orchestratorEnabled'];
const SECRET_FIELDS = new Set(['ttsArgs', 'sttOptions', 'ttsOptions']);
const PENDING = new Set([...FIELDS, 'configuration', 'runtime disabled']);
function clean(value, limit = 512) {
  if (value === undefined || value === null) return '';
  return [...String(value).replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')].slice(0, limit).join('');
}
function wrap(text) {
  const rows = []; let row = '';
  for (const value of text.split(/\s+/).filter(Boolean)) {
    let word = [...value];
    if (word.length > 64 && row) { rows.push(row); row = ''; }
    while (word.length > 64) { rows.push(word.slice(0, 64).join('')); word = word.slice(64); }
    const tail = word.join('');
    if (row && [...row].length + 1 + word.length > 64) { rows.push(row); row = ''; }
    row += (row ? ' ' : '') + tail;
  }
  if (row || !rows.length) rows.push(row);
  return rows;
}
function configLines(value, saved = false) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return ['unavailable'];
  const fields = [...FIELDS.filter(key => saved || Object.hasOwn(value, key)), ...(saved ? LEGACY_INERT.filter(key => Object.hasOwn(value, key)) : [])];
  if (!fields.length) return ['(no recognized settings)'];
  return fields.map(key => {
    const item = value[key];
    if (item === undefined) return `${key}: INHERIT`;
    if (LEGACY_INERT.includes(key)) return `${key}: ${typeof item === 'boolean' ? item : '(invalid value)'} (legacy, inert)`;
    if (SECRET_FIELDS.has(key)) return `${key}: configured (redacted)${key === 'ttsArgs' && Array.isArray(item) ? `; ${item.length} argv items` : ''}`;
    return `${key}: ${['boolean', 'number', 'string'].includes(typeof item) ? clean(item) : '(invalid value)'}`;
  });
}
function summary({ savedInvalid, desiredInvalid, running, active, pendingReload, checks, controlSelected }) {
  if (savedInvalid) return ['Saved preferences invalid.', 'Review saved preferences; original data was not changed.'];
  if (desiredInvalid) return ['Desired configuration invalid.', 'Review desired configuration.'];
  if (!running) return ['Active runtime unavailable.', 'Review runtime status and configuration.'];
  if (checks.some(c => c?.status === 'missing/invalid')) return ['Active static check failed.', 'Review check details and remediation below.'];
  if (pendingReload.some(key => PENDING.has(key))) return ['Pending activation; desired configuration not checked.', 'Review pending changes before activating preferences.'];
  if (active?.sttEnabled === false && active?.ttsEnabled === false) return ['Both directions disabled.', 'Review configuration if voice is needed.'];
  const selected = ['stt', 'tts'].filter(key => active?.[`${key}Enabled`] === true);
  const required = [];
  if (active?.sttEnabled === true) required.push('stt.capture.0', 'stt.capture.1', ...(active.sttAdapter ? ['stt.adapter'] : ['stt.reference.0', 'stt.reference.1', 'stt.model.0', 'stt.model.1']));
  if (active?.ttsEnabled === true) required.push(...(active.ttsCommand ? ['tts.adapter'] : ['tts.python', 'tts.model.0', 'tts.model.1']));
  if (active?.sttEnabled === true && active.remoteControlEnabled === true && controlSelected === true) required.push('control.host');
  const complete = selected.length > 0 && required.every(code => {
    const rows = checks.filter(c => c?.code === code);
    return rows.length === 1 && rows[0].status === 'ok';
  });
  if (!complete) return ['Active static checks not checked or incomplete.', 'Review check details and configuration.'];
  return ['Active static checks passed.', 'Inference and audio untested; review details before use.'];
}
export async function openVoiceDoctor(ctx, { saved, desired, active, pendingReload = [], running = true, checks = [], signal, savedInvalid = false, desiredInvalid = false, controlSelected = false, readerSelected = false } = {}) {
  if (ctx?.mode !== 'tui' || ctx.hasUI !== true || !ctx.ui?.select || signal?.aborted) return;
  const sections = [
    ['Diagnosis', summary({ savedInvalid, desiredInvalid, running, active, pendingReload, checks, controlSelected })],
    ['Saved preferences (USER scope)', savedInvalid ? ['invalid saved preferences; original data was not changed'] : configLines(saved, true)],
    ['Resolved desired configuration (saved > CLI bootstrap > environment > defaults)', desiredInvalid ? ['invalid desired configuration'] : configLines(desired)],
    ['Active runtime snapshot', running ? configLines(active) : ['unavailable: runtime is not running']],
    ['Process reader and control selection', [
      `Reader selected for this process: ${readerSelected === true ? 'yes' : 'no'}.`,
      'To select the reader, restart Pi with --voice-reader on.',
      'Saving ON and /reload cannot select an unflagged process.',
      'Reading also needs effective finalReaderEnabled permission and active TTS; saved OFF wins.',
      `Remote receiver selected for this process: ${controlSelected === true ? 'yes' : 'no'}.`,
      'Reader and control selection are independent; selection does not prove startup, recording or audible playback.',
    ]],
    ['Pending reload (loaded preferences vs desired; no automatic changes)', pendingReload.filter(key => PENDING.has(key)).map(key => clean(key, 80))],
  ];
  for (const check of checks.slice(0, 12)) {
    if (!check || typeof check !== 'object') continue;
    sections.push([`Check ${clean(check.code, 80)} — ${clean(check.status, 24)}`, [clean(check.label), clean(check.detail, 200), clean(check.remediation, 200)].filter(Boolean)]);
  }
  sections.push(['Static-only review', ['No inference, audio, native/custom imports, processes, saving, or activation.', 'Footer: readonly; no settings applied.']]);
  const rows = sections.flatMap(([heading, lines]) => [heading, ...(lines.length ? lines : ['(none)'])].flatMap(wrap));
  const pages = [];
  for (let offset = 0; offset < rows.length; offset += 8) pages.push(rows.slice(offset, offset + 8).join('\n'));
  let index = 0;
  for (;;) {
    if (signal?.aborted) return;
    const choices = [...(index ? ['Back'] : []), ...(index < pages.length - 1 ? ['Next'] : []), 'Close'];
    const choice = await ctx.ui.select(`VoiceBridge doctor — ${index + 1}/${pages.length}\n${pages[index]}`, choices, { signal });
    if (signal?.aborted) return;
    if (choice === 'Next' && index < pages.length - 1) index++;
    else if (choice === 'Back' && index > 0) index--;
    else return; // Close, Esc, or an unexpected selection never loops forever.
  }
}
