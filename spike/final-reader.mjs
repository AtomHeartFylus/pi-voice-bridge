// In-memory only. Items carry the assistant entry they came from and are re-verified before playback. Segment boundaries preserve every code point, including whitespace.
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

import { resolveFinalQueueLimits, createRecentIds } from './final-queue-policy.mjs';
import { isSpeakableText } from './response-speech.mjs';

// Queue bounds (see final-queue-policy.mjs): maxMessages and maxUnits cover EVERY retained item, including the active
// one and items held for another branch; completed segments still count because their text is retained until the item
// is removed. Overflow evicts the oldest WAITING item(s), never the active one, and never truncates; a final that cannot
// fit even then is rejected whole. Each limit event is one structured onLimit call carrying counts only, never text.
// A final whose text the speech channel would reject (control characters, ill-formed text) is skipped whole and never
// queued, evicting nothing. The decision uses the whole text, so a control-only segment cannot be dropped silently.
// Its id is remembered so a re-delivery is ignored. One onSkip event carries counts only.
// Duplicate protection = ids currently queued (always) + the last maxRecentIds removed ids (finite window, not forever).
export function createFinalReader({ speech, canPlay = () => true, canPlayItem = () => true, onHold = () => {}, onStatus = () => {}, onError = () => {}, onLimit = () => {}, onSkip = () => {}, limits: limitOverrides } = {}) {
  const limits = resolveFinalQueueLimits(limitOverrides);
  const queue = [], queued = new Set(), recent = createRecentIds(limits.maxRecentIds), holds = new Set(), counters = { evicted: 0, rejected: 0, skipped: 0 };
  let active = null, disposed = false, waiting = false, sequence = 0, queuedUnits = 0;
  const notify = () => { try { onStatus({ disposed, holds: [...holds], active: !!active, phase: active?.phase, waiting, pendingMessages: queue.length, pendingUnits: queuedUnits }); } catch {} };
  // Removal is always by identity: the active or finished item is not necessarily queue[0].
  function remove(item) {
    const index = queue.indexOf(item);
    if (index < 0) return false;
    queue.splice(index, 1); queuedUnits -= item.units;
    if (item.id !== undefined) { queued.delete(item.id); recent.add(item.id); }
    return true;
  }
  const usage = () => ({ messages: queue.length, units: queuedUnits, recentIds: recent.size });
  const emit = event => { try { onLimit({ source: 'reader', ...event, queuedMessages: queue.length, queuedUnits, maxMessages: limits.maxMessages, maxUnits: limits.maxUnits }); } catch {} };
  const fail = (message) => { holds.add('error'); try { onError({ message: String(message).slice(0, 200) }); } catch {} notify(); };
  function snapshot() {
    return { disposed, holds: [...holds], active: !!active, waiting, limits, usage: usage(), counters: { ...counters },
      queue: queue.map(x => ({ id: x.id, session: x.session, text: x.segments.slice(x.cursor).join(''), units: x.units, completedSegments: x.cursor, totalSegments: x.segments.length })) };
  }
  const anchorCurrent = item => { try { return canPlayItem({ id: item.id, session: item.session, entryId: item.entryId }) === true; } catch { return false; } };
  // The earliest queued item whose original session/branch anchor is current: FIFO among eligible items, so an item held
  // for another branch never blocks (or is spoken in place of) a current one.
  const pickCurrent = () => queue.find(anchorCurrent);
  function pump() {
    if (disposed || active || waiting || !queue.length) return;
    // The 'anchor' hold is self-releasing: it exists only while NO queued item is current, and lasts until one is.
    if (holds.has('anchor') && pickCurrent()) { holds.delete('anchor'); notify(); }
    if (holds.size) return;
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
      // Nothing is discarded: when no queued item is current, all are retained under the 'anchor' hold (reported for the
      // head). /voice resume cannot bypass this check; it re-evaluates it.
      const item = pickCurrent();
      if (!item) { const head = queue[0]; holds.add('anchor'); try { onHold({ id: head.id, session: head.session }); } catch {} notify(); return; }
      // Pure formatting contains no spoken word and needs no player acknowledgement.
      while (item.cursor < item.segments.length && !item.segments[item.cursor].trim()) item.cursor++;
      if (item.cursor === item.segments.length) { remove(item); notify(); pump(); return; }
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
    if (state.item.cursor === state.item.segments.length) remove(state.item);
    notify(); pump();
  }
  function enqueue(text, { id, session, entryId } = {}) {
    if (disposed) throw new Error('Reader disposed');
    if (typeof text !== 'string') throw new TypeError('text must be a string');
    if (!text.trim()) return false;
    if (id !== undefined && (queued.has(id) || recent.has(id))) return false;
    const units = text.length;
    if (!isSpeakableText(text)) {
      counters.skipped++; if (id !== undefined) recent.add(id);
      try { onSkip({ reason: 'unspeakable', units }); } catch {}
      return false;
    }
    if (units > limits.maxUnits) { counters.rejected++; emit({ action: 'rejected', reason: 'oversize', incomingUnits: units }); return false; }
    // Oldest waiting items (never the active one) are evicted until the new final fits. If it cannot fit even then,
    // nothing is evicted and the new final is rejected so audio and acknowledgements are untouched.
    let messages = queue.length, total = queuedUnits;
    const victims = [];
    for (const waitingItem of queue) {
      if (messages < limits.maxMessages && total + units <= limits.maxUnits) break;
      if (waitingItem === active?.item) continue;
      victims.push(waitingItem); messages--; total -= waitingItem.units;
    }
    if (messages >= limits.maxMessages || total + units > limits.maxUnits) { counters.rejected++; emit({ action: 'rejected', reason: 'capacity', incomingUnits: units }); return false; }
    const overMessages = queue.length >= limits.maxMessages, overUnits = queuedUnits + units > limits.maxUnits, evictedUnits = victims.reduce((n, v) => n + v.units, 0);
    for (const victim of victims) remove(victim);
    if (id !== undefined) queued.add(id);
    queue.push({ id, session, entryId, segments: partition(text), cursor: 0, units }); queuedUnits += units;
    if (victims.length) { counters.evicted += victims.length; emit({ action: 'evicted', reason: overMessages && overUnits ? 'messages-and-units' : overMessages ? 'messages' : 'units', count: victims.length, units: evictedUnits, incomingUnits: units }); }
    notify(); pump(); return true;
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
