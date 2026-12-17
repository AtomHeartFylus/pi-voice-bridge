import { createHash } from 'node:crypto';
import { resolveFinalQueueLimits, createRecentIds } from './final-queue-policy.mjs';
import { isSpeakableText } from './response-speech.mjs';

// All state is process-local. Call flush after persistence or a failed enqueue.
// Bounds (final-queue-policy.mjs): pending finals, including those held for another branch, are limited by count and by
// UTF-16 units of retained text. Overflow evicts the OLDEST pending final(s) until the new one fits; a single final over
// the unit cap is rejected whole, never truncated. Each limit event is one structured onLimit call (counts only, no text).
// Evicted/rejected message objects stay in the WeakSet so a replayed event cannot re-admit them.
// A final whose text cannot be spoken is skipped at ingress, before eviction or anchor resolution: it never takes a
// queue slot, evicts another reply or waits for an anchor. One onSkip call carries counts only.
// Provenance per pending item is fixed-size: the visible text (inside the caps), a weak reference to the message object,
// stopReason/timestamp, a SHA-256 of the canonical message content and a SHA-256 of the exact branch-id prefix. Neither the
// message, the branch array nor any context is retained. Judging is always against the ONE current context (flush(ctx) or
// the last agentEnd ctx), never a context remembered by an item.
// Delivered-anchor dedup is a global window of the last maxRecentIds (session, entry) keys, not a forever guarantee.
// Canonical, key-order-independent digest for plain structured data. Type/length tags distinguish accepted structures;
// comparison remains subject to SHA-256 collision limitations. Unsupported structures fail closed to identity matching.
// Serialization is streamed into the hash and never retained.
function digestValue(hash, value, depth = 0) {
  if (depth > 64) throw new RangeError('content too deep');
  switch (typeof value) {
    case 'string': hash.update(`s${value.length}:`); hash.update(value, 'utf16le'); return;
    case 'number': hash.update(`d${Object.is(value, -0) ? '-0' : String(value)};`); return;
    case 'boolean': hash.update(value ? 't' : 'f'); return;
    case 'undefined': hash.update('u'); return;
    case 'bigint': hash.update(`i${value};`); return;
    case 'object': {
      if (value === null) { hash.update('n'); return; }
      if (Object.getOwnPropertySymbols(value).some(key => Object.prototype.propertyIsEnumerable.call(value, key))) throw new TypeError('symbolic content');
      if (Array.isArray(value)) {
        const keys = Object.keys(value);
        if (keys.length !== value.length || keys.some((key, i) => key !== String(i))) throw new TypeError('non-plain array');
        hash.update(`a${value.length}[`); for (let i = 0; i < value.length; i++) digestValue(hash, value[i], depth + 1); hash.update(']'); return;
      }
      const prototype = Object.getPrototypeOf(value);
      if (prototype !== Object.prototype && prototype !== null) throw new TypeError('non-plain content');
      const keys = Object.keys(value).sort();
      hash.update(`${prototype === null ? 'z' : 'o'}${keys.length}{`);
      for (const key of keys) { digestValue(hash, key, depth + 1); digestValue(hash, value[key], depth + 1); }
      hash.update('}'); return;
    }
    default: throw new TypeError('unsupported content value');
  }
}
const contentDigest = content => { try { const hash = createHash('sha256'); digestValue(hash, content); return hash.digest('hex'); } catch { return null; } };
// Digest of the first `length` entry ids; null if the branch is shorter or an id is not a non-empty string.
function prefixDigest(branch, length) {
  if (!Array.isArray(branch) || branch.length < length) return null;
  const hash = createHash('sha256');
  for (let i = 0; i < length; i++) { const id = branch[i]?.id; if (typeof id !== 'string' || !id) return null; hash.update(`${id.length}:`); hash.update(id, 'utf16le'); }
  return hash.digest('hex');
}
const usableContext = ctx => typeof ctx?.sessionManager?.getSessionId === 'function' && typeof ctx.sessionManager.getBranch === 'function';

export function createFinalCollector({ isEligible, onFinal, onUnresolved = () => {}, onLimit = () => {}, onSkip = () => {}, limits: limitOverrides } = {}) {
  const limits = resolveFinalQueueLimits(limitOverrides);
  const pending = [], seenObjects = new WeakSet(), delivered = createRecentIds(limits.maxRecentIds), counters = { evicted: 0, rejected: 0, skipped: 0 };
  let flushing = false, pendingUnits = 0, current = null;
  const deliveryKey = (session, id) => JSON.stringify([session, id]);
  const emit = event => { try { onLimit({ source: 'collector', ...event, pendingMessages: pending.length, pendingUnits, maxMessages: limits.maxMessages, maxUnits: limits.maxUnits }); } catch {} };
  function drop(item) {
    const index = pending.indexOf(item);
    if (index < 0) return false;
    pending.splice(index, 1); pendingUnits -= item.text.length; item.removed = true; return true;
  }
  function report(item, reason) {
    if (item.reported) return;
    item.reported = true;
    try { onUnresolved({ session: item.session, id: item.id, text: item.text, reason }); } catch {}
  }
  // flush(ctx): ctx, when it is a real context, is the actual current one. Without it the last known current context
  // (from agentEnd or a previous flush(ctx)) is used. Flushing is deliberately not gated on settings/UI eligibility.
  function flush(ctx) {
    if (usableContext(ctx)) current = ctx;
    if (flushing) return;
    flushing = true;
    try {
      for (const item of [...pending]) {
        if (item.removed) continue;
        try {
          const sm = current?.sessionManager;
          if (!sm) { report(item, 'session unavailable'); continue; }
          // An item whose session/branch is not the current one is never delivered, but it must not block
          // finals that do belong to the current branch; it stays pending until its own branch returns.
          if (sm.getSessionId() !== item.session) { report(item, 'session unavailable'); continue; }
          const branch = sm.getBranch();
          if (!Array.isArray(branch)) { report(item, 'branch unavailable'); break; }
          if (prefixDigest(branch, item.prefixLength) !== item.prefixDigest) { report(item, 'branch unavailable'); continue; }
          const entries = branch.filter(e => e?.type === 'message' && typeof e.id === 'string' && e.id && e.message?.role === 'assistant');
          const original = item.messageRef.deref();
          const identity = original ? entries.filter(e => e.message === original) : [];
          const matches = identity.length ? identity : entries.filter(e => item.contentDigest !== null && Number.isFinite(item.timestamp) && e.message.timestamp === item.timestamp && contentDigest(e.message.content) === item.contentDigest);
          const entry = matches.at(-1);
          if (!entry) { report(item, 'anchor unavailable'); break; }
          item.id = entry.id;
          const key = deliveryKey(item.session, item.id);
          if (delivered.has(key)) { drop(item); continue; }
          if (onFinal(item.text, { id: item.id, session: item.session, stopReason: item.stopReason }) !== true) { report(item, 'delivery rejected'); break; }
          delivered.add(key);
          drop(item);
        } catch { report(item, 'anchor or delivery failed'); break; }
      }
    } finally { flushing = false; }
  }
  function agentEnd(event, ctx) {
    try {
      if (usableContext(ctx)) current = ctx;
      if (!isEligible(ctx) || event?.type !== 'agent_end' || !Array.isArray(event.messages)) return false;
      const message = event.messages.filter(m => m?.role === 'assistant').at(-1);
      if (!message || !['stop', 'length'].includes(message.stopReason) || !Array.isArray(message.content)) return false;
      const text = message.content.filter(p => p?.type === 'text' && typeof p.text === 'string').map(p => p.text).join('');
      if (!text.trim() || seenObjects.has(message)) return false;
      const sm = ctx.sessionManager, session = sm.getSessionId(), branch = sm.getBranch();
      if (typeof session !== 'string' || !session || !Array.isArray(branch) || branch.some(e => typeof e?.id !== 'string' || !e.id)) return false;
      seenObjects.add(message);
      const units = text.length;
      if (!isSpeakableText(text)) { counters.skipped++; try { onSkip({ reason: 'unspeakable', units }); } catch {} return false; }
      if (units > limits.maxUnits) { counters.rejected++; emit({ action: 'rejected', reason: 'oversize', incomingUnits: units }); return false; }
      const victims = []; let messages = pending.length, total = pendingUnits;
      for (const old of pending) {
        if (messages < limits.maxMessages && total + units <= limits.maxUnits) break;
        victims.push(old); messages--; total -= old.text.length;
      }
      const overMessages = pending.length >= limits.maxMessages, overUnits = pendingUnits + units > limits.maxUnits, evictedUnits = victims.reduce((n, v) => n + v.text.length, 0);
      for (const victim of victims) drop(victim);
      const proof = prefixDigest(branch, branch.length);
      pending.push({ messageRef: new WeakRef(message), text, session, stopReason: message.stopReason, timestamp: message.timestamp, contentDigest: contentDigest(message.content), prefixLength: branch.length, prefixDigest: proof, reported: false }); pendingUnits += units;
      if (victims.length) { counters.evicted += victims.length; emit({ action: 'evicted', reason: overMessages && overUnits ? 'messages-and-units' : overMessages ? 'messages' : 'units', count: victims.length, units: evictedUnits, incomingUnits: units }); }
      flush();
      return true;
    } catch { return false; }
  }
  return { agentEnd, flush, snapshot: () => ({ pending: pending.map(({ text, session, id }) => ({ text, session, id })), limits, usage: { messages: pending.length, units: pendingUnits, recentIds: delivered.size, provenanceUnits: pending.reduce((n, p) => n + (p.contentDigest?.length ?? 0) + p.prefixDigest.length, 0) }, counters: { ...counters } }) };
}
