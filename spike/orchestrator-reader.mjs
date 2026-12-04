// In-memory only. Segment boundaries preserve every code point, including whitespace.
function partition(text) {
  const points = Array.from(text);
  const result = [];
  let start = 0;
  while (start < points.length) {
    let end = Math.min(start + 240, points.length), sentence = -1, space = -1, spoken = false;
    for (let i = start; i < end; i++) {
      if (!/\s/u.test(points[i])) spoken = true;
      if (/\s/u.test(points[i])) {
        space = i + 1;
        if (spoken && i > start && /[.!?\n]/u.test(points[i - 1])) sentence = i + 1;
      }
    }
    if (sentence > start) end = sentence;
    else if (end < points.length && space > start) end = space;
    result.push(points.slice(start, end).join('')); start = end;
  }
  return result;
}

export function createOrchestratorReader({ speech, canPlay = () => true, onStatus = () => {}, onError = () => {} }) {
  const queue = [], ids = new Set(), holds = new Set();
  let active = null, disposed = false, waiting = false, sequence = 0;
  const notify = () => { try { onStatus({ disposed, holds: [...holds], active: !!active, phase: active?.phase, waiting, pendingMessages: queue.length }); } catch {} };
  const fail = (message) => { holds.add('error'); try { onError({ message: String(message).slice(0, 200) }); } catch {} notify(); };
  function snapshot() {
    return { disposed, holds: [...holds], active: !!active, waiting,
      queue: queue.map(x => ({ id: x.id, session: x.session, text: x.segments.slice(x.cursor).join(''), completedSegments: x.cursor, totalSegments: x.segments.length })) };
  }
  function pump() {
    if (disposed || active || waiting || holds.size || !queue.length) return;
    try {
      if (!canPlay()) return;
      if (speech.busy()) {
        waiting = true; notify();
        Promise.resolve(speech.whenIdle()).then(() => { waiting = false; notify();
          // An already resolved idle promise while still busy must not spin.
          try { if (!speech.busy()) pump(); } catch (e) { fail(e.message); }
        }, e => { waiting = false; fail(e?.message ?? e); });
        return;
      }
      const item = queue[0];
      // Pure formatting contains no spoken word and needs no player acknowledgement.
      while (item.cursor < item.segments.length && !item.segments[item.cursor].trim()) item.cursor++;
      if (item.cursor === item.segments.length) { queue.shift(); notify(); pump(); return; }
      const segments = [];
      for (let i = item.cursor; i < item.segments.length && segments.length < 16 && item.segments[i].trim(); i++) segments.push(item.segments[i]);
      const state = { token: ++sequence, item, segments, acknowledged: 0, invalid: false, ticket: null, phase: 'synthesizing' };
      active = state;
      const progress = count => {
        if (active !== state || state.invalid) return;
        if (!Number.isInteger(count) || count < state.acknowledged || count > state.acknowledged + 1 || count > segments.length) {
          state.invalid = true; fail('Invalid speech progress'); return;
        }
        item.cursor += count - state.acknowledged; state.acknowledged = count; notify();
      };
      state.ticket = speech.startSegments(segments, { onProgress: progress, onState: phase => {
        if (active !== state || state.invalid || state.stopping || disposed || !['synthesizing', 'speaking'].includes(phase)) return;
        state.phase = phase; notify();
      } });
      Promise.resolve(state.ticket.closed).then(result => close(state, result), e => close(state, { ok: false, reason: e?.message ?? e }));
      notify();
    } catch (e) { active = null; fail(e?.message ?? e); }
  }
  function close(state, result) {
    if (active !== state) return;
    active = null;
    const valid = result && Number.isInteger(result.completedSegments) && result.completedSegments === state.acknowledged;
    if (!valid || state.invalid) fail('Invalid or missing speech acknowledgement');
    else if (!result.ok && !(state.stopping && (result.reason === 'stopped' || result.reason === 'cancelled'))) fail(result.reason || 'Speech failed');
    else if (result.ok && state.acknowledged !== state.segments.length) fail('Speech closed without full acknowledgement');
    if (state.item.cursor === state.item.segments.length) queue.shift();
    notify(); pump();
  }
  function enqueue(text, { id, session } = {}) {
    if (disposed) throw new Error('Reader disposed');
    if (typeof text !== 'string') throw new TypeError('text must be a string');
    if (!text.trim()) return false;
    if (id !== undefined && ids.has(id)) return false;
    if (id !== undefined) ids.add(id);
    queue.push({ id, session, segments: partition(text), cursor: 0 }); notify(); pump(); return true;
  }
  async function pause(reason = 'user') {
    holds.add(reason); notify();
    const state = active;
    if (!state) return true;
    state.stopping = true;
    try {
      if (!state.stopPromise) {
        try { state.stopPromise = Promise.resolve(state.ticket.stop()); }
        catch (error) { state.stopPromise = Promise.reject(error); }
      }
      const stopped = await state.stopPromise;
      if (!stopped) return false;
      await state.ticket.closed;
      return active !== state;
    } catch (e) { fail(e?.message ?? e); return false; }
  }
  function resume(reason = 'user') { holds.delete(reason); notify(); pump(); }
  function wake() { pump(); }
  async function dispose() { disposed = true; return pause('dispose'); }
  return { enqueue, pause, resume, wake, snapshot, dispose };
}
