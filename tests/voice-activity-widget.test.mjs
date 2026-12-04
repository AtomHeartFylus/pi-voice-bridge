import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createVoiceActivityWidget } from '../spike/voice-activity-widget.mjs';

// Deterministic truncation: cuts to width, appends "…" when cut (width 0 => '').
const truncateToWidth = (s, w) => (w <= 0 ? '' : s.length <= w ? s : s.slice(0, Math.max(0, w - 1)) + '…');
const theme = () => { const calls = []; return { calls, fg: (t, s) => { calls.push(t); return `<${t}>${s}</${t}>`; } }; };
const strip = s => s.replace(/<\/?[a-zA-Z]+>/g, '');
function env() {
  const timers = [];
  let nextId = 1;
  const setInterval = (fn, ms) => { const t = { id: nextId++, fn, ms, cleared: false, unref() { this.unrefd = true; } }; timers.push(t); return t; };
  const clearInterval = t => { t.cleared = true; };
  const tui = { renders: 0, requestRender() { this.renders++; } };
  return { timers, setInterval, clearInterval, tui, active: () => timers.filter(t => !t.cleared) };
}
const make = (e, phase = 'listening', text = 'Listening… speak now') =>
  createVoiceActivityWidget(text, phase, { truncateToWidth, setInterval: e.setInterval, clearInterval: e.clearInterval });

test('no timer at creation or before mount', () => {
  const e = env(); make(e);
  assert.equal(e.timers.length, 0);
});

test('mount starts one 120ms unref timer and ticks request render', () => {
  const e = env(); const w = make(e); const c = w.factory(e.tui, theme());
  assert.equal(e.timers.length, 1); assert.equal(e.timers[0].ms, 120); assert.ok(e.timers[0].unrefd);
  e.timers[0].fn(); e.timers[0].fn();
  assert.equal(e.tui.renders, 2);
  c.dispose();
});

test('works when timer has no unref', () => {
  const e = env();
  const w = createVoiceActivityWidget('x', 'preparing', { truncateToWidth, setInterval: () => ({}), clearInterval() {} });
  w.factory(e.tui, theme()).dispose();
});

for (const phase of ['listening', 'speaking', 'preparing', 'transcribing']) {
  test(`${phase}: single line, full text kept, width-safe, semantic tokens only`, () => {
    const e = env(); const th = theme(); const text = 'Hello world status';
    const c = make(e, phase, text).factory(e.tui, th);
    for (const width of [1, 5, 12, 40, 80, 200]) {
      const out = c.render(width);
      assert.equal(typeof out === 'string' ? 1 : out.length, 1);
      const line = Array.isArray(out) ? out[0] : out;
      assert.ok(!line.includes('\n'));
      assert.ok(strip(line).length <= width, `width ${width}: ${strip(line)}`);
    }
    const wide = strip(c.render(200)[0]);
    assert.ok(wide.includes(text));
    assert.ok(th.calls.length > 0);
    assert.ok(th.calls.every(t => ['accent', 'success', 'warning', 'error', 'muted', 'dim', 'text'].includes(t)), th.calls.join());
    c.dispose();
  });
}

test('animation is fixed-width and advances per tick; phases differ', () => {
  const e = env(); const frames = {};
  for (const phase of ['listening', 'speaking', 'preparing', 'transcribing']) {
    const c = make(e, phase, 'T').factory(e.tui, theme());
    const seq = [];
    for (let i = 0; i < 6; i++) { seq.push(strip(c.render(100)[0]).replace(/ T$/, '')); e.timers.at(-1).fn(); }
    frames[phase] = seq;
    assert.equal(new Set(seq.map(s => s.length)).size, 1, `${phase} fixed width`);
    assert.ok(new Set(seq).size > 1, `${phase} animates`);
    c.dispose();
  }
  assert.notDeepEqual(frames.listening, frames.speaking);
});

test('render has no side effects on theme and is deterministic without ticks', () => {
  const e = env(); const th = theme(); const before = Object.keys(th).join();
  const c = make(e).factory(e.tui, th);
  assert.equal(c.render(60)[0], c.render(60)[0]);
  assert.equal(Object.keys(th).join(), before);
  c.invalidate(); c.dispose();
});

test('component dispose stops its own timer only, idempotent, no repaint after', () => {
  const e = env(); const w = make(e);
  const a = w.factory(e.tui, theme()); const b = w.factory(e.tui, theme());
  a.dispose(); a.dispose();
  assert.equal(e.timers[0].cleared, true); assert.equal(e.timers[1].cleared, false);
  const n = e.tui.renders; e.timers[0].fn();
  assert.equal(e.tui.renders, n);
  b.dispose();
});

test('owner dispose stops all mounted, ignores queued ticks, idempotent', () => {
  const e = env(); const w = make(e);
  w.factory(e.tui, theme()); w.factory(e.tui, theme());
  w.dispose(); w.dispose();
  assert.equal(e.active().length, 0);
  e.timers.forEach(t => t.fn());
  assert.equal(e.tui.renders, 0);
});

test('late factory after owner dispose renders static, never starts timer', () => {
  const e = env(); const w = make(e); w.dispose();
  const c = w.factory(e.tui, theme());
  assert.equal(e.timers.length, 0);
  const line = c.render(80)[0];
  assert.ok(strip(line).includes('Listening… speak now'));
  c.dispose(); c.invalidate();
  assert.equal(e.timers.length, 0);
});

test('invalid arguments fail explicitly', () => {
  const e = env(); const o = { truncateToWidth, setInterval: e.setInterval, clearInterval: e.clearInterval };
  assert.throws(() => createVoiceActivityWidget('x', 'bogus', o), TypeError);
  assert.throws(() => createVoiceActivityWidget('x', undefined, o), TypeError);
  assert.throws(() => createVoiceActivityWidget(5, 'listening', o), TypeError);
  assert.throws(() => createVoiceActivityWidget('x', 'listening', {}), TypeError);
  assert.throws(() => createVoiceActivityWidget('x', 'listening', { truncateToWidth, setInterval: 1 }), TypeError);
  const c = make(e).factory(e.tui, theme());
  assert.throws(() => c.render(NaN), TypeError);
  assert.throws(() => c.render(-1), TypeError);
  c.dispose();
  assert.throws(() => make(e).factory(null, theme()), TypeError);
  assert.throws(() => make(e).factory(e.tui, {}), TypeError);
  assert.equal(e.active().length, 0);
});
