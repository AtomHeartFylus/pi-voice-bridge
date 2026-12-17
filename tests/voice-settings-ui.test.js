const { test } = require('node:test');
const assert = require('node:assert/strict');

async function run(decisions, { saved = {}, active = { sttEnabled: true, autoSend: true, maxSeconds: 60, ttsEnabled: false }, fail = false, failure, mode = 'tui', hasUI = true, pendingReload = true, preview, captureStartup, savedAfter, process } = {}) {
  const { openVoiceSettings } = await import('../spike/voice-settings-ui.mjs');
  const calls = [], notices = [], menus = [], inputs = [];
  const ctx = { mode, hasUI, ui: {
    select: async (title, options) => {
      menus.push({ title, options });
      assert.ok(decisions.length, `Unexpected select after decisions exhausted: ${title}`);
      const decision = decisions.shift();
      if (decision === undefined) return undefined;
      const selected = options.find(row => row === decision || row.startsWith(decision + ' |'));
      assert.notEqual(selected, undefined, `Unavailable choice ${decision} in ${title}`);
      return selected;
    },
    input: async (title, placeholder) => { inputs.push({ title, placeholder }); assert.ok(decisions.length, 'Unexpected input after decisions exhausted'); return decisions.shift(); },
    notify: (...args) => notices.push(args),
  }};
  const result = await openVoiceSettings(ctx, { file: '/agent/voice-bridge.json', active, saved, preview, captureStartup, process, save: async patch => {
    calls.push(patch); if (fail) throw failure ?? Error('disk');
    const stored = { ...saved };
    for (const [key, value] of Object.entries(patch)) { if (value === null) delete stored[key]; else stored[key] = value; }
    return { saved: savedAfter ?? stored, active, pendingReload };
  } });
  assert.equal(decisions.length, 0, 'all user decisions were exercised');
  return { calls, notices, menus, inputs, result };
}
const save = ['Back', 'Review and save', 'Save changes'];
const detail = (r, label) => r.menus.find(menu => menu.title.startsWith(label + '\n'));

test('settings starts with a short task-oriented menu rather than raw configuration fields', async () => {
  const r = await run(['Cancel']);
  const root = r.menus[0];
  for (const label of ['Voice input', 'Spoken replies', 'Optional workflows', 'Advanced backends']) {
    assert.ok(root.options.some(row => row === label || row.startsWith(label + ' |')), label);
  }
  assert.ok(root.options.length <= 7);
  assert.ok(root.title.split('\n').length <= 4);
  assert.ok(root.options.every(row => row.length <= 90));
  assert.doesNotMatch(root.options.join('\n'), /sttEnabled|finalReaderEnabled|sttOptions|active:|stored:|draft:/);
  assert.match(root.title, /shared across projects/i);
  assert.deepEqual(r.calls, []);
});
test('false persists and unselected inherited CLI value is not written', async () => {
  const r = await run(['Voice input', 'Voice input permission', 'OFF', ...save]);
  assert.deepEqual(r.calls, [{ sttEnabled: false }]);
  const field = detail(r, 'Voice input permission');
  assert.match(field.title, /In use now: ON/);
  assert.match(field.title, /Saved preference: Use startup value/);
  assert.match(field.title, /does not open the microphone/);
});
test('scope and activation help distinguishes preferences from module-code replacement', async () => {
  const r = await run(['About these settings', 'Back', 'Cancel']);
  const help = r.menus[1].title;
  assert.match(help, /\/agent\/voice-bridge.json/);
  assert.match(help, /USER scope.*current and future/);
  assert.match(help, /explicit \/reload/);
  assert.match(help, /\.mjs code updates: start a new Pi process/);
  assert.match(help, /reload does not guarantee fresh code/);
  assert.match(help, /not running hardware/);
  assert.match(help, /OFF is not a stop-now action/);
  assert.deepEqual(r.calls, []);
});
test('reset persisted field sends null and explains that startup value may restore ON', async () => {
  const r = await run(['Voice input', 'Send dictated messages automatically', 'Use startup value', ...save], { saved: { autoSend: true } });
  assert.deepEqual(r.calls, [{ autoSend: null }]);
  const field = detail(r, 'Send dictated messages automatically');
  assert.match(field.title, /removes the saved override.*ON/);
  assert.match(field.title, /OFF: review and edit an unsent draft/);
  assert.match(field.title, /ON: send.*without reviewing/);
  assert.match(r.menus.find(menu => menu.title.startsWith('Review ')).options[0], /Startup:/);
});
test('explicit path and number reset; Esc cancels input without changing another field', async () => {
  const r = await run(['Advanced backends', 'Text-to-speech (TTS)', 'Python executable', 'Use startup value', 'Back',
    'Speech-to-text (STT)', 'STT models folder', 'Edit value', undefined, 'Back', 'Back',
    'Voice input', 'Recording time limit', 'Use startup value', ...save], { saved: { python: '/bin/python', maxSeconds: 60 } });
  assert.deepEqual(r.calls, [{ python: null, maxSeconds: null }]);
});
test('blank input keeps a saved value and also keeps an existing unsaved edit', async () => {
  const r = await run(['Voice input', 'Recording time limit', 'Edit value', '30', 'Recording time limit', 'Edit value', '', ...save], { saved: { maxSeconds: 60 } });
  assert.deepEqual(r.calls, [{ maxSeconds: 30 }]);
  assert.match(r.inputs[0].title, /blank keeps your value/);
  const p = await run(['Advanced backends', 'Text-to-speech (TTS)', 'Python executable', 'Edit value', '', 'Back', 'Back', 'Review and save', 'Cancel'], { saved: { python: '/bin/python' } });
  assert.deepEqual(p.calls, []);
});
test('cancel, returned-to-original and unchanged inheritance do not save', async () => {
  assert.deepEqual((await run(['Voice input', 'Voice input permission', 'OFF', 'Back', 'Cancel'])).calls, []);
  assert.deepEqual((await run(['Voice input', 'Voice input permission', 'Use startup value', 'Back', 'Review and save', 'Cancel'])).calls, []);
  assert.deepEqual((await run(['Voice input', 'Voice input permission', 'ON', 'Voice input permission', 'OFF', 'Back', 'Review and save', 'Cancel'], { saved: { sttEnabled: false } })).calls, []);
});
test('back and Esc navigate without saving or discarding a draft', async () => {
  const r = await run(['Voice input', 'Recording time limit', 'Edit value', '30', undefined, 'Review and save', undefined,
    'Advanced backends', 'Speech-to-text (STT)', undefined, undefined, 'Review and save', 'Save changes']);
  assert.deepEqual(r.calls, [{ maxSeconds: 30 }]);
});
test('review precedes save, shows timing, and permits inspection and correction', async () => {
  const r = await run(['Voice input', 'Recording time limit', 'Edit value', '30', 'Voice input permission', 'OFF', 'Back',
    'Review and save', 'Recording time limit', 'Edit value', '45', 'Save changes'], { saved: { maxSeconds: 60 } });
  assert.deepEqual(r.calls, [{ maxSeconds: 45, sttEnabled: false }]);
  const review = r.menus.find(menu => menu.title.startsWith('Review '));
  assert.match(review.title, /not saved yet/);
  assert.match(review.title, /does not reload.*stop.*record.*play/);
  assert.ok(review.options.some(row => /Recording time limit.*60 s -> 30 s; next capture/.test(row)));
  assert.ok(review.options.some(row => /Voice input permission.*reload needed/.test(row)));
});
test('failed save retains full draft and permits inspection then cancel', async () => {
  const r = await run(['Voice input', 'Voice input permission', 'OFF', ...save, 'Back', 'Voice input', 'Voice input permission', 'Back', 'Back', 'Cancel'], { fail: true });
  assert.deepEqual(r.calls, [{ sttEnabled: false }]);
  assert.match(r.notices[0][0], /Save failed.*Draft retained/);
  const lastField = r.menus.filter(menu => menu.title.startsWith('Voice input permission\n')).at(-1);
  assert.match(lastField.title, /Unsaved change: OFF/);
  assert.match(lastField.title, /In use now: ON/);
});
test('non TUI and no UI do not save or prompt', async () => {
  for (const opt of [{ mode: 'rpc' }, { hasUI: false }]) {
    const r = await run([], opt);
    assert.deepEqual(r.calls, []); assert.deepEqual(r.menus, []);
  }
});
test('backend values are only exposed on deliberate field inspection, never in any compact row or notice', async () => {
  const values = { python: '/C7PATH/python', ttsArgs: ['C7ARGS'], sttOptions: { token: 'C7STT' }, ttsOptions: { token: 'C7TTS' } };
  const r = await run(['Advanced backends', 'Text-to-speech (TTS)', 'Python executable', 'Use startup value', 'Python executable', 'Back',
    'TTS arguments', 'Back', 'TTS options', 'Back', 'Back', 'Speech-to-text (STT)', 'STT options', 'Edit value',
    '{"token":"C7DRAFT","extra":true}', 'STT options', 'Back', 'Back', 'Back',
    'Review and save', 'STT options', 'Back', 'Back', 'Advanced backends', 'Speech-to-text (STT)', 'STT options', 'Use startup value',
    'STT options', 'Back', 'Back', 'Back', 'Voice input', 'Send dictated messages automatically', 'OFF', ...save], {
    active: { sttEnabled: true, ttsEnabled: false, ...values }, saved: values,
    preview: () => ({ ...values, python: '/C7STARTPATH/python', sttOptions: { token: 'C7STARTOPT' } }),
  });
  const notice = r.notices.map(args => args.join(' ')).join('\n');
  const expectedDetails = { C7PATH: 'Python executable', C7STARTPATH: 'Python executable', C7ARGS: 'TTS arguments',
    C7STT: 'STT options', C7TTS: 'TTS options', C7DRAFT: 'STT options', C7STARTOPT: 'STT options' };
  for (const [sentinel, label] of Object.entries(expectedDetails)) {
    const containing = r.menus.filter(menu => menu.title.includes(sentinel));
    assert.ok(containing.length, `full ${sentinel} value remains deliberately inspectable`);
    assert.ok(containing.every(menu => menu.title.startsWith(label + '\n')), 'values only occur in the relevant detail titles');
    for (const menu of r.menus) assert.ok(!menu.options.some(row => row.includes(sentinel)), `compact rows leaked ${sentinel}`);
    assert.ok(!notice.includes(sentinel));
  }
  const rows = r.menus.flatMap(menu => menu.options);
  assert.ok(rows.some(row => row === 'Python executable | Path set'));
  assert.ok(rows.some(row => row === 'Python executable | Startup: Path set (unsaved)'));
  assert.ok(rows.some(row => row === 'TTS arguments | 1 arguments'));
  assert.ok(rows.some(row => row === 'TTS options | 1 options'));
  assert.ok(rows.some(row => row === 'STT options | 2 options (unsaved)'));
  assert.ok(rows.some(row => row === 'STT options | Startup: 1 options (unsaved)'));
  assert.ok(rows.some(row => /STT options \| 1 options -> 2 options; reload needed/.test(row)));
  assert.match(detail(r, 'STT options').title, /not credential storage/i);
  assert.match(notice, /Send dictated messages automatically/);
  assert.match(notice, /Active permissions: voice input ON, spoken replies OFF/);
  assert.match(notice, /Preference reload required:/);
});
test('save errors do not disclose backend input and retain draft with useful guidance', async () => {
  const cases = [
    [Object.assign(Error('C7SECRET'), { code: 'EEXIST' }), /lock/i],
    [Object.assign(Error('C7SECRET'), { code: 'EPERM' }), /permission|access/i],
    [Error('Settings changed since preview; C7SECRET'), /changed/i],
    [Object.assign(Error('C7SECRET'), { code: 'VOICE_SETTINGS_FORMAT' }), /invalid.*settings|invalid.*preferences/i],
    [Error('C7SECRET'), /inspect|retry/i],
  ];
  for (const [failure, category] of cases) {
    const r = await run(['Voice input', 'Send dictated messages automatically', 'OFF', ...save, 'Back', 'Voice input',
      'Send dictated messages automatically', 'Back', 'Back', 'Cancel'], {
      saved: { ttsArgs: ['C7SECRET'], sttOptions: { token: 'C7SECRET' }, ttsOptions: { token: 'C7SECRET' } }, fail: true, failure,
    });
    const notice = r.notices.map(args => args.join(' ')).join('\n');
    assert.ok(!notice.includes('C7SECRET'));
    assert.match(notice, /Save failed.*Draft retained/);
    assert.match(notice, category);
    assert.match(r.menus.filter(menu => menu.title.startsWith('Send dictated messages automatically\n')).at(-1).title, /Unsaved change: OFF/);
  }
});
test('invalid number, relative path and malformed backend JSON are rejected', async () => {
  const r = await run(['Voice input', 'Recording time limit', 'Edit value', '301', 'Back',
    'Advanced backends', 'Text-to-speech (TTS)', 'Python executable', 'Edit value', 'relative',
    'TTS arguments', 'Edit value', '{}', 'Back', 'Back', 'Review and save', 'Cancel']);
  assert.equal(r.notices.filter(([, type]) => type === 'error').length, 3);
  assert.deepEqual(r.calls, []);
});
test('all supported fields remain reachable with plain-language labels', async () => {
  const sections = [
    [['Voice input'], ['Voice input permission', 'Send dictated messages automatically', 'Recording time limit']],
    [['Spoken replies'], ['Spoken reply permission', 'Read other assistant replies']],
    [['Optional workflows'], ['Dictate while Pi is working', 'Windows remote-control permission']],
    [['Advanced backends', 'Speech-to-text (STT)'], ['STT runtime folder', 'STT models folder', 'STT adapter file', 'STT options']],
    [['Advanced backends', 'Text-to-speech (TTS)'], ['Kokoro folder', 'Python executable', 'TTS command', 'TTS arguments', 'TTS options']],
    [['Advanced backends', 'Remote control'], ['Remote-control executable']],
  ];
  for (const [navigation, labels] of sections) {
    const r = await run([...navigation, ...labels.flatMap(label => [label, 'Back']), ...navigation.map(() => 'Back'), 'Cancel']);
    for (const label of labels) assert.ok(detail(r, label), label);
    assert.deepEqual(r.calls, []);
  }
});
test('reader and remote permission explanations preserve explicit process selection and consent', async () => {
  const r = await run(['Spoken replies', 'Read other assistant replies', 'Back', 'Back', 'Optional workflows', 'Windows remote-control permission', 'Back', 'Back', 'Cancel']);
  const reader = detail(r, 'Read other assistant replies').title;
  assert.match(reader, /all eligible assistant finals/i);
  assert.match(reader, /typed messages/); assert.match(reader, /TTS/); assert.match(reader, /Optional reader/i);
  assert.match(reader, /legacy readerEnabled/i); assert.match(reader, /permission/i); assert.match(reader, /not automatic reading/i);
  assert.match(reader, /--voice-reader on/); assert.match(reader, /restart/i);
  assert.match(reader, /\/reload cannot select/); assert.match(reader, /user-wide/i); assert.match(reader, /OFF always wins/);
  assert.match(reader, /Requires \/reload/); assert.doesNotMatch(reader, /in-session|\/voice reader/i);
  const remote = detail(r, 'Windows remote-control permission').title;
  assert.match(remote, /Windows/); assert.match(remote, /--voice-control on/); assert.match(remote, /OFF always wins/);
  assert.match(remote, /permission/i); assert.match(remote, /Requires \/reload/);
  assert.doesNotMatch(r.menus.map(menu => menu.title).join('\n'), /Exocom|orchestrator ownership|verified owner/i);
});
test('saving optional modes writes only explicit choices and repeats process flags in review', async () => {
  const r = await run(['Spoken replies', 'Read other assistant replies', 'ON', 'Back', 'Optional workflows', 'Windows remote-control permission', 'OFF', ...save], { saved: { readerEnabled: true, orchestratorEnabled: true, autoSend: true } });
  assert.deepEqual(r.calls, [{ finalReaderEnabled: true, remoteControlEnabled: false }]);
  const review = r.menus.find(menu => menu.title.startsWith('Review '));
  assert.match(review.title, /--voice-reader on/);
  const control = await run(['Optional workflows', 'Windows remote-control permission', 'ON', ...save]);
  assert.match(control.menus.find(menu => menu.title.startsWith('Review ')).title, /--voice-control on/);
});
test('stored legacy true is inert, shown only in help and never translated', async () => {
  const saved = { readerEnabled: true, orchestratorEnabled: true };
  const r = await run(['About these settings', 'Back', 'Spoken replies', 'Read other assistant replies', 'Back', 'Back',
    'Optional workflows', 'Windows remote-control permission', 'Back', 'Back', 'Cancel'], { saved, active: { finalReaderEnabled: false, remoteControlEnabled: false } });
  assert.match(r.menus[1].title, /readerEnabled.*orchestratorEnabled/);
  assert.match(r.menus[1].title, /inert/);
  for (const label of ['Read other assistant replies', 'Windows remote-control permission']) {
    assert.match(detail(r, label).title, /In use now: OFF\nSaved preference: Use startup value/);
  }
  assert.deepEqual(r.calls, []);
  const clean = await run(['About these settings', 'Back', 'Cancel']);
  assert.doesNotMatch(clean.menus[1].title, /inert|legacy/i);
});
test('reader permission can inherit without touching stored legacy keys', async () => {
  const r = await run(['Spoken replies', 'Read other assistant replies', 'Use startup value', ...save], { saved: { finalReaderEnabled: true, readerEnabled: true } });
  assert.deepEqual(r.calls, [{ finalReaderEnabled: null }]);
});
test('stored pending permission is not misrepresented as active', async () => {
  const r = await run(['Spoken replies', 'Read other assistant replies', 'Back', 'Back', 'Cancel'], { saved: { finalReaderEnabled: true }, active: { finalReaderEnabled: false } });
  assert.match(r.menus[1].options.find(row => row.startsWith('Read other assistant replies |')), /ON \(saved; not active\)/);
  assert.match(detail(r, 'Read other assistant replies').title, /In use now: OFF\nSaved preference: ON/);
});
test('inheriting a saved OFF previews the actual startup ON in details and review', async () => {
  const r = await run(['Spoken replies', 'Read other assistant replies', 'Use startup value', 'Read other assistant replies', 'Back', ...save], {
    saved: { finalReaderEnabled: false }, active: { finalReaderEnabled: false },
    preview: patch => { assert.deepEqual(patch, { finalReaderEnabled: null }); return { finalReaderEnabled: true }; },
  });
  assert.deepEqual(r.calls, [{ finalReaderEnabled: null }]);
  const field = r.menus.filter(menu => menu.title.startsWith('Read other assistant replies\n')).at(-1);
  assert.match(field.title, /In use now: OFF/);
  assert.match(field.title, /Startup: ON/);
  assert.match(field.title, /Unsaved change: Startup: ON/);
  const review = r.menus.find(menu => menu.title.startsWith('Review '));
  assert.match(review.options[0], /OFF -> Startup: ON/);
  assert.match(review.title, /--voice-reader on/);
});
test('failed startup preview is explicit and does not expose errors or invent a resolved value', async () => {
  const r = await run(['Spoken replies', 'Read other assistant replies', 'Use startup value', 'Back', 'Review and save', 'Back', 'Cancel'], {
    saved: { finalReaderEnabled: false }, preview: () => { throw Error('C7SECRET'); },
  });
  assert.deepEqual(r.calls, []);
  assert.doesNotMatch(JSON.stringify(r.menus) + JSON.stringify(r.notices), /C7SECRET/);
  assert.match(r.menus.find(menu => menu.title.startsWith('Review ')).options[0], /Startup: unavailable/);
});
test('empty review and reverting the last change return to the opening menu without closing it', async () => {
  for (const prefix of [ ['Review and save'], ['Voice input', 'Recording time limit', 'Edit value', '30', 'Back',
    'Review and save', 'Recording time limit', 'Use startup value'] ]) {
    const r = await run([...prefix, 'Voice input', 'Recording time limit', 'Edit value', '45', ...save]);
    assert.deepEqual(r.calls, [{ maxSeconds: 45 }]);
    assert.ok(r.notices.some(([text]) => text === 'No changes to save.'));
    assert.ok(r.menus.filter(menu => menu.title.startsWith('Voice settings\n')).length >= 2);
  }
});
test('save notices pin exact pending labels and spell out optional process selection', async () => {
  for (const [section, label, key, flag] of [
    ['Spoken replies', 'Read other assistant replies', 'finalReaderEnabled', '--voice-reader on'],
    ['Optional workflows', 'Windows remote-control permission', 'remoteControlEnabled', '--voice-control on'],
  ]) {
    for (const choice of ['ON', 'Use startup value']) {
      const r = await run([section, label, choice, ...save], { saved: { [key]: false }, active: { [key]: false },
        preview: () => ({ [key]: true }), pendingReload: [key] });
      const notice = r.notices.at(-1)[0];
      assert.ok(notice.includes(`Preference reload required: ${label}.`));
      assert.ok(notice.includes(flag));
      assert.match(notice, /process.*launched|launch.*Pi/i);
      assert.doesNotMatch(notice, /Run \/reload to apply:/);
      const review = r.menus.find(menu => menu.title.startsWith('Review '));
      assert.doesNotMatch(review.title, /saved OFF wins/);
    }
  }
  const r = await run(['Voice input', 'Voice input permission', 'OFF', ...save], { pendingReload: ['sttEnabled', 'runtime disabled', 'configuration'] });
  const notice = r.notices.at(-1)[0];
  assert.match(notice, /Preference reload required: Voice input permission, Voice runtime is not active, Configuration needs review\./);
  assert.doesNotMatch(notice, /runtime disabled|\bconfiguration\b/);
});
test('saved inactive capture choices need an explicit review and save before next capture', async () => {
  for (const [key, label, activeValue, savedValue, choices] of [
    ['autoSend', 'Send dictated messages automatically', false, true, ['ON']],
    ['maxSeconds', 'Recording time limit', 60, 30, ['Edit value', '30']],
  ]) {
    const inspect = await run(['Voice input', label, 'Back', 'Back', 'About these settings', 'Back', 'Cancel'], {
      active: { [key]: activeValue }, saved: { [key]: savedValue },
    });
    assert.match(detail(inspect, label).title, /Saved preference is not active/);
    assert.match(detail(inspect, label).title, /Re-select.*save.*\/reload/);
    assert.doesNotMatch(detail(inspect, label).title, /Next capture; no reload needed/);
    assert.match(inspect.menus.find(menu => menu.title.startsWith('About voice settings')).title, /Only capture choices explicitly saved here/);
    assert.deepEqual(inspect.calls, []);
    const applied = await run(['Voice input', label, ...choices, ...save], { active: { [key]: activeValue }, saved: { [key]: savedValue } });
    assert.deepEqual(applied.calls, [{ [key]: savedValue }]);
    const review = applied.menus.find(menu => menu.title.startsWith('Review '));
    assert.match(review.options[0], /apply saved choice; next capture/);
    const cancelled = await run(['Voice input', label, ...choices, 'Back', 'Cancel'], { active: { [key]: activeValue }, saved: { [key]: savedValue } });
    assert.deepEqual(cancelled.calls, []);
  }
});
const optionalPermissions = [
  ['Spoken replies', 'Read other assistant replies', 'finalReaderEnabled', '--voice-reader on'],
  ['Optional workflows', 'Windows remote-control permission', 'remoteControlEnabled', '--voice-control on'],
];
for (const [section, label, key, flag] of optionalPermissions) {
  test(`${key}: OFF results omit process-launch guidance, including inheritance and pending-only saves`, async () => {
    for (const choice of ['OFF', 'Use startup value']) {
      const r = await run([section, label, choice, ...save], { saved: { [key]: true }, active: { [key]: true }, preview: () => ({ [key]: false }), pendingReload: [key] });
      assert.doesNotMatch(r.notices.at(-1)[0], new RegExp(flag));
      assert.ok(r.notices.at(-1)[0].includes(`Preference reload required: ${label}.`));
    }
    const other = await run(['Voice input', 'Recording time limit', 'Edit value', '30', ...save], {
      saved: { [key]: true }, active: { [key]: true }, savedAfter: { [key]: false, maxSeconds: 30 }, pendingReload: [key],
    });
    assert.doesNotMatch(other.notices.at(-1)[0], new RegExp(flag));
  });
  test(`${key}: ON process guidance covers drafted-only and pending-only triggers separately`, async () => {
    for (const choice of ['ON', 'Use startup value']) {
      const drafted = await run([section, label, choice, ...save], {
        saved: { [key]: false }, active: { [key]: true }, preview: () => ({ [key]: true }), pendingReload: [],
      });
      assert.ok(drafted.notices.at(-1)[0].includes(flag), 'a reviewed ON still needs process selection even without pending reload');
      assert.doesNotMatch(drafted.notices.at(-1)[0], /Preference reload required:/);
    }
    const pending = await run(['Voice input', 'Recording time limit', 'Edit value', '30', ...save], {
      saved: { [key]: false }, active: { [key]: false }, savedAfter: { [key]: true, maxSeconds: 30 }, pendingReload: [key],
    });
    assert.deepEqual(pending.calls, [{ maxSeconds: 30 }]);
    assert.ok(pending.notices.at(-1)[0].includes(flag), 'unselected ON pending from another writer needs process selection too');
  });
}
test('undefined in-use backend values describe absence, not the inheritance action', async () => {
  const r = await run(['Advanced backends', 'Text-to-speech (TTS)', 'TTS command', 'Back', 'TTS options', 'Back', 'Back', 'Back', 'Cancel'], { active: {} });
  for (const label of ['TTS command', 'TTS options']) {
    assert.match(detail(r, label).title, /In use now: Not configured/);
    assert.doesNotMatch(detail(r, label).title, /may restore an ON value/);
    assert.match(r.menus.find(menu => menu.title.startsWith('Text-to-speech (TTS)\n')).options.find(row => row.startsWith(label + ' |')), /Not configured$/);
  }
});
test('object content equality removes an edit instead of saving a reordered copy', async () => {
  const r = await run(['Advanced backends', 'Speech-to-text (STT)', 'STT options', 'Edit value', '{"b":2,"a":1}', 'Back', 'Back', 'Review and save', 'Cancel'], { saved: { sttOptions: { a: 1, b: 2 } } });
  assert.deepEqual(r.calls, []);
});

const reviewOf = r => r.menus.find(menu => menu.title.startsWith('Review '));
test('reader and remote detail state per-process selection separately from permission', async () => {
  const cases = [
    ['Spoken replies', 'Read other assistant replies', 'finalReaderEnabled', 'reader', '--voice-reader on'],
    ['Optional workflows', 'Windows remote-control permission', 'remoteControlEnabled', 'control', '--voice-control on'],
  ];
  for (const [section, label, key, selector, flag] of cases) {
    const open = (selected, permission) => run([section, label, 'Back', 'Back', 'Cancel'], {
      active: { [key]: permission }, process: { running: true, reader: false, control: false, [selector]: selected },
    });
    const off = detail(await open(false, true), label).title;
    assert.ok(off.includes(`In use now: permission ON; this Pi process is not selected (restart Pi with ${flag})`), off);
    assert.doesNotMatch(off, /In use now: ON\n/, 'a bare ON would read as active');
    assert.doesNotMatch(off, /(saving|\/reload) (will )?select/i);
    const blocked = detail(await open(false, false), label).title;
    assert.ok(blocked.includes(`permission OFF; this Pi process is not selected (restart Pi with ${flag})`), blocked);
    const on = detail(await open(true, true), label).title;
    assert.ok(on.includes(`permission ON; this Pi process is selected with ${flag}`), on);
    assert.doesNotMatch(on, /not selected/);
    const vetoed = detail(await open(true, false), label).title;
    assert.ok(vetoed.includes(`permission OFF; this Pi process is selected with ${flag}, but the permission blocks it`), vetoed);
  }
  const other = await run(['Voice input', 'Voice input permission', 'Back', 'Back', 'Cancel'], { process: { running: true, reader: false, control: false } });
  assert.doesNotMatch(detail(other, 'Voice input permission').title, /this Pi process/i);
});
test('legacy readerEnabled and orchestratorEnabled are never offered as a row, option or settable key', async () => {
  const legacy = /\b(readerEnabled|orchestratorEnabled)\b/;
  const sections = [
    [['Voice input'], ['Voice input permission', 'Send dictated messages automatically', 'Recording time limit']],
    [['Spoken replies'], ['Spoken reply permission', 'Read other assistant replies']],
    [['Optional workflows'], ['Dictate while Pi is working', 'Windows remote-control permission']],
    [['Advanced backends', 'Speech-to-text (STT)'], ['STT runtime folder', 'STT models folder', 'STT adapter file', 'STT options']],
    [['Advanced backends', 'Text-to-speech (TTS)'], ['Kokoro folder', 'Python executable', 'TTS command', 'TTS arguments', 'TTS options']],
    [['Advanced backends', 'Remote control'], ['Remote-control executable']],
  ];
  for (const stored of [{}, { readerEnabled: true, orchestratorEnabled: true }]) {
    const menus = [];
    for (const [navigation, labels] of sections) {
      const r = await run([...navigation, ...labels.flatMap(label => [label, 'Back']), ...navigation.map(() => 'Back'), 'Cancel'], { saved: stored });
      menus.push(...r.menus);
      for (const label of labels) assert.doesNotMatch(detail(r, label).title.split('\n').find(line => line.startsWith('Setting key:')), legacy);
    }
    for (const menu of menus) for (const row of menu.options) assert.doesNotMatch(row, legacy, `offered in ${menu.title.split('\n')[0]}`);
    // Every settable key reachable from the menu: drive a change in each field and inspect what Save would write.
    const r = await run(['Spoken replies', 'Read other assistant replies', 'ON', 'Back', 'Optional workflows', 'Windows remote-control permission', 'ON', ...save], { saved: stored });
    assert.deepEqual(r.calls, [{ finalReaderEnabled: true, remoteControlEnabled: true }]);
    assert.ok(r.menus.every(menu => menu.options.every(row => !legacy.test(row))));
    assert.ok(Object.keys(r.calls[0]).every(key => !legacy.test(key)));
  }
});
test('startup preview resolving autoSend ON warns on Review that the next capture is sent automatically', async () => {
  const saved = { autoSend: false }, active = { autoSend: false };
  const inherit = await run(['Voice input', 'Send dictated messages automatically', 'Use startup value', 'Back', 'Review and save', 'Back', 'Cancel'], { saved, active, preview: () => ({ autoSend: true }) });
  assert.match(reviewOf(inherit).title, /next capture will be sent automatically/i);
  assert.match(reviewOf(inherit).title, /without reviewing/i);
  const explicit = await run(['Voice input', 'Send dictated messages automatically', 'ON', 'Back', 'Review and save', 'Back', 'Cancel'], { saved, active });
  assert.match(reviewOf(explicit).title, /next capture will be sent automatically/i);
  const off = await run(['Voice input', 'Send dictated messages automatically', 'Use startup value', 'Back', 'Review and save', 'Back', 'Cancel'], { saved: { autoSend: true }, active: { autoSend: true }, preview: () => ({ autoSend: false }) });
  assert.doesNotMatch(reviewOf(off).title, /sent automatically/i);
  const unavailable = await run(['Voice input', 'Send dictated messages automatically', 'Use startup value', 'Back', 'Review and save', 'Back', 'Cancel'], { saved: { autoSend: true }, active: { autoSend: true }, preview: () => { throw Error('C7SECRET'); } });
  assert.doesNotMatch(reviewOf(unavailable).title, /sent automatically|C7SECRET/i);
  const other = await run(['Voice input', 'Recording time limit', 'Edit value', '30', 'Back', 'Review and save', 'Back', 'Cancel'], { active: { autoSend: true, maxSeconds: 60 } });
  assert.doesNotMatch(reviewOf(other).title, /sent automatically/i);
});
test('the auto-send warning uses the flag-only startup value when the full configuration preview fails', async () => {
  const steps = ['Voice input', 'Send dictated messages automatically', 'Use startup value', 'Back', 'Review and save', 'Back', 'Cancel'];
  const broken = () => { throw Error('C7SECRET backend invalid'); };
  const on = await run([...steps], { saved: { autoSend: false }, active: { autoSend: false }, preview: broken, captureStartup: key => ({ autoSend: true, maxSeconds: 45 })[key] });
  assert.match(reviewOf(on).title, /next capture will be sent automatically/i);
  assert.match(reviewOf(on).options[0], /OFF -> Startup: ON/);
  assert.match(detail(on, 'Send dictated messages automatically').title, /Startup: ON/);
  assert.doesNotMatch(JSON.stringify(on.menus), /C7SECRET/);
  const off = await run([...steps], { saved: { autoSend: true }, active: { autoSend: true }, preview: broken, captureStartup: key => ({ autoSend: false, maxSeconds: 45 })[key] });
  assert.doesNotMatch(reviewOf(off).title, /sent automatically|may be ON/i);
  assert.match(detail(off, 'Send dictated messages automatically').title, /Startup: OFF/);
  const seconds = await run(['Voice input', 'Recording time limit', 'Use startup value', 'Back', 'Cancel'], { saved: { maxSeconds: 30 }, active: { maxSeconds: 30 }, preview: broken, captureStartup: key => ({ autoSend: false, maxSeconds: 45 })[key] });
  assert.match(detail(seconds, 'Recording time limit').title, /Startup: 45 s/);
});
test('when no startup value can be determined, Review warns that the next capture may be submitted without review', async () => {
  const steps = ['Voice input', 'Send dictated messages automatically', 'Use startup value', 'Back', 'Review and save', 'Back', 'Cancel'];
  const broken = () => { throw Error('C7SECRET'); };
  for (const captureStartup of [undefined, () => { throw Error('C7SECRET flag'); }]) {
    const r = await run([...steps], { saved: { autoSend: false }, active: { autoSend: false }, preview: broken, captureStartup });
    assert.match(reviewOf(r).title, /Automatic sending may be ON/);
    assert.match(reviewOf(r).title, /may be submitted without review/);
    assert.doesNotMatch(reviewOf(r).title, /will be sent automatically|C7SECRET/);
  }
  const explicitOff = await run(['Voice input', 'Send dictated messages automatically', 'OFF', 'Back', 'Review and save', 'Back', 'Cancel'], { saved: { autoSend: true }, active: { autoSend: true }, preview: broken, captureStartup: () => true });
  assert.doesNotMatch(reviewOf(explicitOff).title, /sent automatically|may be ON|without review/i);
  const unrelated = await run(['Voice input', 'Recording time limit', 'Edit value', '30', 'Back', 'Review and save', 'Back', 'Cancel'], { active: { autoSend: true, maxSeconds: 60 }, preview: broken });
  assert.doesNotMatch(reviewOf(unrelated).title, /sent automatically|may be ON/i);
});
test('an inactive voice runtime is stated plainly and every timing is reload/restart-only', async () => {
  const process = { running: false, reader: false, control: false };
  const r = await run(['Voice input', 'Voice input permission', 'Back', 'Send dictated messages automatically', 'Back', 'Recording time limit', 'Back', 'Back',
    'Spoken replies', 'Read other assistant replies', 'Back', 'Back', 'Advanced backends', 'Text-to-speech (TTS)', 'Python executable', 'Back', 'Back', 'Back', 'Cancel'], { active: {}, process });
  for (const label of ['Voice input permission', 'Send dictated messages automatically', 'Recording time limit', 'Read other assistant replies', 'Python executable']) {
    const title = detail(r, label).title;
    assert.match(title, /voice runtime is not active in this process/i, label);
    assert.doesNotMatch(title, /In use now: Not configured/, label);
    assert.match(title, /Requires \/reload or a restart; saving applies nothing in this process/, label);
    assert.doesNotMatch(title, /next capture/i, label);
  }
  assert.doesNotMatch(detail(r, 'Read other assistant replies').title, /this Pi process is (not )?selected/);
  const saved = await run(['Voice input', 'Send dictated messages automatically', 'ON', ...save], { active: {}, process, pendingReload: [] });
  assert.deepEqual(saved.calls, [{ autoSend: true }]);
  assert.match(reviewOf(saved).options[0], /reload needed/);
  assert.doesNotMatch(reviewOf(saved).options[0], /next capture/);
  assert.match(saved.notices.at(-1)[0], /voice runtime is not active in this process.*\/reload or restart/i);
  assert.doesNotMatch(saved.notices.at(-1)[0], /No reload required|apply to the next capture/);
});
