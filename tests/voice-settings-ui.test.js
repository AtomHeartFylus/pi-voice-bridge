const { test } = require('node:test');
const assert = require('node:assert/strict');

async function run(decisions, { saved = {}, active = { sttEnabled: true, autoSend: true }, fail = false, failure, mode = 'tui', hasUI = true } = {}) {
  const { openVoiceSettings } = await import('../spike/voice-settings-ui.mjs');
  const calls = [], notices = [], menus = [];
  const ctx = { mode, hasUI, ui: {
    select: async (title, options) => { menus.push({ title, options }); const v = decisions.shift(); if (v === undefined) return undefined; return options.find(x => x === v || x.startsWith(v + ' |')) ?? v; },
    input: async () => decisions.shift(),
    notify: (...args) => notices.push(args),
  }};
  const result = await openVoiceSettings(ctx, { file: '/agent/voice-bridge.json', active, saved, save: async patch => { calls.push(patch); if (fail) throw failure ?? Error('disk'); return { saved: patch, active, pendingReload: true }; } });
  assert.equal(decisions.length, 0);
  return { calls, notices, menus, result };
}
test('false persists and unselected inherited CLI value is not written', async () => {
  const r = await run(['sttEnabled', 'OFF', 'Save']);
  assert.deepEqual(r.calls, [{ sttEnabled: false }]);
  assert.match(r.menus[0].title, /\/agent\/voice-bridge.json/);
  assert.match(r.menus[0].options[1], /active: true.*stored: INHERIT/);
});
test('UI distinguishes preference reload from module-code process restart', async () => {
  const r = await run(['Cancel']);
  assert.match(r.menus[0].title, /JSON preferences: explicit reload/);
  assert.match(r.menus[0].title, /\.mjs code updates: start a new Pi process/);
  assert.match(r.menus[0].title, /reload does not guarantee fresh code/);
  assert.deepEqual(r.calls, []);
});
test('reset persisted field sends null', async () => {
  const r = await run(['autoSend', 'INHERIT', 'Save'], { saved: { autoSend: true } });
  assert.deepEqual(r.calls, [{ autoSend: null }]);
});
test('empty path and number reset; undefined cancels input', async () => {
  const r = await run(['python', '', 'maxSeconds', '', 'sttModels', undefined, 'Save'], { saved: { python: '/bin/python', maxSeconds: 60 } });
  assert.deepEqual(r.calls, [{ python: null, maxSeconds: null }]);
});
test('cancel and unchanged do not save', async () => {
  assert.deepEqual((await run(['sttEnabled', 'OFF', 'Cancel'])).calls, []);
  assert.deepEqual((await run(['sttEnabled', 'INHERIT', 'Save'])).calls, []);
});
test('failed save retains draft and permits cancel', async () => {
  const r = await run(['sttEnabled', 'OFF', 'Save', 'Cancel'], { fail: true });
  assert.deepEqual(r.calls, [{ sttEnabled: false }]);
  assert.match(r.notices[0][0], /Save failed.*Draft retained/);
  assert.match(r.menus.at(-1).options[0], /draft: false/);
});
test('non TUI and no UI do not save', async () => {
  for (const opt of [{ mode: 'rpc' }, { hasUI: false }]) assert.deepEqual((await run([], opt)).calls, []);
});
test('success notices keep unrelated stored JSON out of notification text', async () => {
  const values = { ttsArgs: ['C7ARGS'], sttOptions: { token: 'C7STT' }, ttsOptions: { token: 'C7TTS' } };
  const r = await run(['autoSend', 'OFF', 'Save'], { active: { sttEnabled: true, ttsEnabled: false, ...values }, saved: values });
  const notice = r.notices.map(args => args.join(' ')).join('\n');
  for (const sentinel of ['C7ARGS', 'C7STT', 'C7TTS']) {
    assert.ok(r.menus[0].options.some(row => row.includes(sentinel)), 'deliberate review rows may show stored values');
    assert.ok(!notice.includes(sentinel));
  }
  assert.match(r.menus[0].title, /not credential storage/i);
  assert.match(notice, /autoSend/);
  assert.match(notice, /Active modes: STT on, TTS off/);
  assert.match(notice, /reload required|pending/i);
});
test('save errors do not disclose stored JSON and retain the draft with useful guidance', async () => {
  const cases = [
    [Object.assign(Error('C7SECRET'), { code: 'EEXIST' }), /lock/i],
    [Object.assign(Error('C7SECRET'), { code: 'EPERM' }), /permission|access/i],
    [Error('Settings changed since preview; C7SECRET'), /changed/i],
    [Object.assign(Error('C7SECRET'), { code: 'VOICE_SETTINGS_FORMAT' }), /invalid.*settings|invalid.*preferences/i],
    [Error('C7SECRET'), /inspect|retry/i],
  ];
  for (const [failure, category] of cases) {
    const sentinel = 'C7SECRET';
    const r = await run(['autoSend', 'OFF', 'Save', 'Cancel'], {
      saved: { ttsArgs: [sentinel], sttOptions: { token: sentinel }, ttsOptions: { token: sentinel } },
      fail: true, failure,
    });
    const notice = r.notices.map(args => args.join(' ')).join('\n');
    assert.ok(!notice.includes(sentinel));
    assert.match(notice, /Save failed.*Draft retained/);
    assert.match(notice, category);
    assert.match(r.menus.at(-1).options.find(row => row.startsWith('autoSend |')), /draft: false/);
  }
});
test('invalid input is rejected', async () => {
  const r = await run(['maxSeconds', '301', 'python', 'relative', 'Save']);
  assert.equal(r.notices.length, 2); assert.deepEqual(r.calls, []);
});
