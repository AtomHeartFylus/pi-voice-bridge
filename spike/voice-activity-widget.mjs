// Pure activity-widget helper. No SDK import, no I/O, no timers until a factory is mounted.
// Animation is state-only decoration, not an audio amplitude measurement.
const INTERVAL_MS = 120;
const WAVE = [1, 3, 5, 7, 5, 3, 1, 2];            // heights into BARS
const BARS = '▁▂▃▄▅▆▇█';
const PULSE = ['·', '•', '●', '⬤', '●', '•'];
const PHASES = {
  listening: { token: 'error', frames: 8, draw: i => Array.from({ length: 8 }, (_, k) => BARS[WAVE[(i + k) % 8] ]).join('') },
  speaking: { token: 'accent', frames: PULSE.length, draw: i => `${PULSE[i % PULSE.length]}${PULSE[(i + 2) % PULSE.length]}${PULSE[(i + 4) % PULSE.length]}` },
  preparing: { token: 'warning', frames: 8, draw: i => bar(i) },
  transcribing: { token: 'accent', frames: 8, draw: i => bar(i) },
};
function bar(i) {
  const pos = i % 8;
  return `[${Array.from({ length: 8 }, (_, k) => (k === pos ? '█' : k < pos ? '▒' : '░')).join('')}]`;
}

export function createVoiceActivityWidget(text, phase, options) {
  if (typeof text !== 'string') throw new TypeError('text must be a string');
  if (typeof phase !== 'string' || !Object.hasOwn(PHASES, phase)) throw new TypeError(`unsupported phase: ${String(phase)}`);
  const { truncateToWidth, setInterval: setTimer = globalThis.setInterval, clearInterval: clearTimer = globalThis.clearInterval } = options ?? {};
  if (typeof truncateToWidth !== 'function') throw new TypeError('truncateToWidth must be a function');
  if (typeof setTimer !== 'function') throw new TypeError('setInterval must be a function');
  if (typeof clearTimer !== 'function') throw new TypeError('clearInterval must be a function');
  const spec = PHASES[phase];
  const line = text.replace(/[\r\n]+/g, ' '); // single line; content otherwise preserved
  const mounted = new Set();
  let ownerDisposed = false;

  function factory(tui, theme) {
    if (!tui || typeof tui.requestRender !== 'function') throw new TypeError('tui.requestRender must be a function');
    if (!theme || typeof theme.fg !== 'function') throw new TypeError('theme.fg must be a function');
    let frame = 0;
    let timer;
    let disposed = false;
    const stop = () => {
      disposed = true;
      mounted.delete(component);
      if (timer !== undefined) { const t = timer; timer = undefined; clearTimer(t); }
    };
    const component = {
      render(width) {
        if (!Number.isFinite(width) || width < 0) throw new TypeError('width must be a non-negative finite number');
        const glyphs = theme.fg(spec.token, spec.draw(frame));
        const body = theme.fg('text', line);
        const full = `${glyphs} ${body}`;
        return [truncateToWidth(full, Math.floor(width))];
      },
      invalidate() {},
      dispose: stop,
    };
    if (ownerDisposed) { disposed = true; return component; }
    mounted.add(component);
    timer = setTimer(() => {
      if (disposed || ownerDisposed) return;
      frame = (frame + 1) % spec.frames;
      tui.requestRender();
    }, INTERVAL_MS);
    if (timer && typeof timer.unref === 'function') timer.unref();
    return component;
  }

  function dispose() {
    ownerDisposed = true;
    for (const c of [...mounted]) c.dispose();
    mounted.clear();
  }
  return { factory, dispose };
}
