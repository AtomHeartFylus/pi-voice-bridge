const { test } = require('node:test');
const assert = require('node:assert/strict');
const load = () => import('../spike/voice-doctor-ui.mjs');
function harness(input = {}) {
  const dialogs = [], notices = []; let answers = [];
  const ctx = { mode: 'tui', hasUI: true, ui: { select: async (...args) => { dialogs.push(args); return answers.length ? answers.shift() : 'Close'; }, notify: (...args) => notices.push(args) } };
  return { ctx, dialogs, notices, answer(...values) { answers = values; }, run: async options => (await load()).openVoiceDoctor(ctx, { saved: { sttEnabled: false, sttOptions: { TOKEN: 'SENTINEL' } }, desired: { sttEnabled: true, sttRuntime: '/desired' }, active: { sttEnabled: false, sttRuntime: '/active', ttsArgs: ['SENTINEL'], ttsOptions: { TOKEN: 'SENTINEL' } }, ...input, ...options }) };
}
function visitAll(h) {
  h.ctx.ui.select = async (...args) => {
    h.dialogs.push(args); assert.ok(h.dialogs.length < 100, 'UI navigation must terminate');
    const [, page, total] = args[0].match(/— (\d+)\/(\d+)/);
    return +page < +total ? 'Next' : 'Close';
  };
}
function text(h) { return h.dialogs.map(([title]) => title).join('\n').replace(/\s+/g, ' '); }

test('first page gives an actionable, honest snapshot diagnosis', async () => {
  const active = { sttEnabled: true, ttsEnabled: false, sttAdapter: '/adapter' };
  const ok = ['stt.capture.0', 'stt.capture.1', 'stt.adapter'].map(code => ({ code, status: 'ok' })).concat([{ code: 'tts', status: 'not-required' }, { code: 'control.host', status: 'not-checked' }, { code: 'execution', status: 'not-checked' }]);
  const cases = [
    [{ savedInvalid: true }, /saved preferences invalid/i, /review/i],
    [{ desiredInvalid: true }, /desired configuration invalid/i, /review/i],
    [{ running: false }, /runtime unavailable/i, /review/i],
    [{ active, checks: [{ code: 'stt.adapter', status: 'missing/invalid' }] }, /active static check failed/i, /review/i],
    [{ active, checks: ok, pendingReload: ['sttRuntime'] }, /pending activation/i, /desired.*not checked/i],
    [{ active, checks: ok, pendingReload: ['finalReaderEnabled'] }, /pending activation/i, /desired.*not checked/i],
    [{ active, checks: ok, pendingReload: ['remoteControlEnabled'] }, /pending activation/i, /desired.*not checked/i],
    [{ active, checks: [] }, /not checked/i, /review/i],
    [{ active: { sttEnabled: false, ttsEnabled: false }, checks: ok }, /both.*disabled/i, /review/i],
    [{ active, checks: ok }, /active static checks passed/i, /inference.*audio.*untested/i],
    [{ active, checks: [{ code: 'stt.adapter', status: 'not-checked' }] }, /not checked/i, /review/i],
  ];
  for (const [input, diagnosis, next] of cases) {
    const h = harness(input); await h.run();
    const first = h.dialogs[0][0].replace(/\s+/g, ' ');
    assert.match(first, diagnosis); assert.match(first, next);
  }
});

test('completion requires every selected schema row including optional enabled control', async () => {
  const snapshots = [
    [{ sttEnabled: true, ttsEnabled: false, sttAdapter: '/adapter' }, ['stt.capture.0', 'stt.capture.1', 'stt.adapter']],
    [{ sttEnabled: true, ttsEnabled: true }, ['stt.capture.0', 'stt.capture.1', 'stt.reference.0', 'stt.reference.1', 'stt.model.0', 'stt.model.1', 'tts.python', 'tts.model.0', 'tts.model.1']],
    [{ sttEnabled: true, ttsEnabled: false, sttAdapter: '/adapter', remoteControlEnabled: true }, ['stt.capture.0', 'stt.capture.1', 'stt.adapter', 'control.host'], true],
    [{ sttEnabled: true, ttsEnabled: false, sttAdapter: '/adapter', remoteControlEnabled: true }, ['stt.capture.0', 'stt.capture.1', 'stt.adapter'], false],
    [{ sttEnabled: false, ttsEnabled: true, ttsCommand: '/adapter', remoteControlEnabled: true }, ['tts.adapter'], true],
  ];
  for (const [active, required, controlSelected = false] of snapshots) {
    const optional = [{ code: 'execution', status: 'not-checked' }, ...(!required.includes('control.host') ? [{ code: 'control.host', status: 'not-checked' }] : []), ...(!active.sttEnabled ? [{ code: 'stt', status: 'not-required' }] : []), ...(!active.ttsEnabled ? [{ code: 'tts', status: 'not-required' }] : [])];
    const rows = required.map(code => ({ code, status: 'ok' }));
    const check = async (checks, expected) => { const h = harness({ active, checks, controlSelected }); await h.run(); assert.match(h.dialogs[0][0].replace(/\s+/g, ' '), expected); };
    await check([...rows, ...optional], /active static checks passed/i);
    for (const row of rows) {
      await check([...rows.filter(item => item !== row), ...optional], /not checked or incomplete/i);
      await check([...rows.map(item => item === row ? { ...item, status: 'not-checked' } : item), ...optional], /not checked or incomplete/i);
    }
  }
});

test('read-only pages redact secrets, separate active from desired, and navigate', async () => {
  const h = harness(); visitAll(h); await h.run();
  assert.ok(h.dialogs.length >= 2);
  for (const value of ['Saved preferences (USER scope)', 'Resolved desired configuration (saved > CLI bootstrap > environment > defaults)', 'Active runtime snapshot', '/desired', '/active', 'configured (redacted)', 'readonly']) assert.ok(text(h).includes(value), value);
  assert.doesNotMatch(JSON.stringify([...h.dialogs, ...h.notices]), /SENTINEL|TOKEN/);
});

test('saved, desired and active diagnostics redact all option and argument values', async () => {
  const states = {};
  const sentinels = [];
  for (const name of ['saved', 'desired', 'active']) {
    const values = ['ARGS', 'STT', 'TTS'].map(kind => `C7_${name}_${kind}`); sentinels.push(...values);
    states[name] = { sttEnabled: true, ttsEnabled: false, ttsArgs: [values[0]], sttOptions: { token: values[1] }, ttsOptions: { token: values[2] } };
  }
  const h = harness(states); visitAll(h); await h.run();
  const serialized = JSON.stringify([...h.dialogs, ...h.notices]);
  for (const sentinel of sentinels) assert.equal(serialized.includes(sentinel), false, sentinel);
  for (const field of ['ttsArgs', 'sttOptions', 'ttsOptions']) assert.equal(text(h).split(`${field}: configured (redacted)`).length - 1, 3, field);
});

test('invalid, unavailable, pending reload and unknown keys do not leak', async () => {
  const h = harness({ savedInvalid: true, desiredInvalid: true, running: false, pendingReload: ['sttRuntime', 'configuration', 'runtime disabled'], checks: [{ code: 'SAFE', status: 'not-checked', label: 'bounded', detail: 'detail\u0001', remediation: 'fix' }], desired: { unknown: 'SENTINEL' } });
  visitAll(h); await h.run();
  for (const value of ['invalid', 'unavailable', 'sttRuntime', 'configuration', 'runtime disabled']) assert.ok(text(h).includes(value), value);
  assert.doesNotMatch(JSON.stringify([...h.dialogs, ...h.notices]), /unknown|SENTINEL|\\u0001/);
});

test('abort prevents stale UI; non-TUI is inert', async () => {
  const h = harness(), controller = new AbortController(); controller.abort(); await h.run({ signal: controller.signal }); assert.equal(h.dialogs.length, 0);
  const n = harness(); n.ctx.mode = 'rpc'; await n.run(); assert.equal(n.dialogs.length, 0);
  const mid = harness(), during = new AbortController();
  mid.ctx.ui.select = async (...args) => { mid.dialogs.push(args); assert.equal(args[2].signal, during.signal); during.abort(); return 'Next'; };
  await mid.run({ signal: during.signal }); assert.equal(mid.dialogs.length, 1);
});

test('known runtime flags are displayed and absent saved fields are inherited', async () => {
  const h = harness({ saved: {}, desired: { finalReaderEnabled: true, remoteControlEnabled: true, busySteering: true, controlHost: '/control' } });
  visitAll(h); await h.run();
  for (const value of ['finalReaderEnabled: true', 'remoteControlEnabled: true', 'busySteering: true', 'controlHost: /control', 'ttsEnabled: INHERIT']) assert.ok(text(h).includes(value), value);
});

test('legacy saved modes are explicitly inert and process selection is not inferred from permission', async () => {
  const h = harness({ saved: { readerEnabled: true, orchestratorEnabled: true }, desired: { finalReaderEnabled: false, remoteControlEnabled: false }, active: { finalReaderEnabled: false, remoteControlEnabled: true }, controlSelected: false });
  visitAll(h); await h.run();
  assert.match(text(h), /readerEnabled: true \(legacy, inert\)/);
  assert.match(text(h), /orchestratorEnabled: true \(legacy, inert\)/);
  assert.match(text(h), /Remote receiver selected for this process: no/);
  assert.match(text(h), /finalReaderEnabled: false/);
  const selected = harness({ controlSelected: true }); visitAll(selected); await selected.run();
  assert.match(text(selected), /Remote receiver selected for this process: yes/);
});

test('reader selection is process-scoped, independent of control and never inferred from saved ON', async () => {
  for (const readerSelected of [false, true]) for (const controlSelected of [false, true]) {
    const h = harness({ saved: { finalReaderEnabled: true }, active: { finalReaderEnabled: true, ttsEnabled: true }, readerSelected, controlSelected });
    visitAll(h); await h.run();
    assert.match(text(h), new RegExp(`Reader selected for this process: ${readerSelected ? 'yes' : 'no'}`));
    assert.match(text(h), new RegExp(`Remote receiver selected for this process: ${controlSelected ? 'yes' : 'no'}`));
    assert.match(text(h), /restart Pi with --voice-reader on/i);
    assert.match(text(h), /Saving ON and \/reload cannot select an unflagged process/i);
  }
  const h = harness({ saved: { finalReaderEnabled: true }, active: { finalReaderEnabled: true } });
  visitAll(h); await h.run(); assert.match(text(h), /Reader selected for this process: no/);
});

test('long unbroken paths and control characters cannot escape bounded page rows', async () => {
  const h = harness({ active: { sttRuntime: '/' + 'x'.repeat(500) + '\u001b[0m' } });
  visitAll(h); await h.run();
  for (const [title] of h.dialogs) {
    const rows = title.split('\n').slice(1);
    assert.ok(rows.length <= 8); assert.ok(rows.every(row => [...row].length <= 64));
    assert.doesNotMatch(title, /\u001b/);
  }
});

test('last page has no looping Next action; Back and Close work without automatic changes', async () => {
  const h = harness(); let returnedBack = false;
  h.ctx.ui.select = async (...args) => {
    h.dialogs.push(args); assert.ok(h.dialogs.length < 100, 'last-page navigation must terminate');
    const [, page, total] = args[0].match(/— (\d+)\/(\d+)/);
    if (+page === +total) { assert.ok(!args[1].includes('Next')); return 'Close'; }
    if (+page === 2 && !returnedBack) { returnedBack = true; return 'Back'; }
    return 'Next';
  };
  await h.run(); assert.equal(returnedBack, true); assert.deepEqual(h.notices, []);
});
