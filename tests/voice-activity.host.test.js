const { test } = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const host = require('./pi-host.cjs');

// Real host rendering utilities, not a physical-terminal or audio acceptance test.
test('native activity fits the installed Pi TUI cell widths and invalidates inside a container', async () => {
  const { truncateToWidth, visibleWidth, Container } = await import(pathToFileURL(host.resolveHostDependency('@earendil-works/pi-tui')).href);
  const { createVoiceActivityWidget } = await import('../spike/voice-activity-widget.mjs');
  const timers = new Set();
  const clock = { setInterval(fn) { const timer = { fn }; timers.add(timer); return timer; }, clearInterval(timer) { timers.delete(timer); } };
  const theme = { fg: (_token, text) => `\x1b[36m${text}\x1b[39m` };
  for (const phase of ['listening', 'speaking', 'preparing', 'transcribing']) {
    const text = 'Listening — F7 finishes, Esc cancels';
    const owner = createVoiceActivityWidget(text, phase, { truncateToWidth, ...clock });
    let renders = 0;
    const component = owner.factory({ requestRender: () => { renders++; } }, theme);
    const container = new Container(); container.addChild(component);
    try {
      for (const width of [0, 1, 2, 7, 24, 80, 160]) {
        const lines = container.render(width);
        assert.equal(lines.length, 1);
        assert.ok(visibleWidth(lines[0]) <= width, `phase ${phase}, width ${width}: ${JSON.stringify(lines)}`);
      }
      const first = container.render(160).join('');
      assert.ok(first.includes(text), 'terminal fitting must not rewrite the status label');
      const widths = [];
      for (let frame = 0; frame < 8; frame++) {
        for (const timer of timers) timer.fn();
        container.invalidate();
        const rendered = container.render(160).join('');
        widths.push(visibleWidth(rendered));
        if (frame === 0) assert.notEqual(rendered, first, `${phase} must animate through the real container`);
      }
      assert.equal(new Set(widths).size, 1, `${phase} must have a stable cell width across frames`);
      assert.equal(renders, 8);
    } finally { owner.dispose(); component.dispose(); }
    assert.equal(timers.size, 0);
  }
});
