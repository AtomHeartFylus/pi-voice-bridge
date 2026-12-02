import { isNativeCompletionMessage, isNativeCompletionStart } from './native-completion.mjs';

// Communication metadata is a display snapshot, not proof of sender identity.
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const has = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

export function isExocomMessage(message) {
  if (!isObject(message) || message.role !== 'custom' || message.customType !== 'exocom_received' || message.display !== true || !Number.isFinite(message.timestamp) || typeof message.content !== 'string' || !message.content.trim() || message.content.length > 65536) return false;
  const card = message.details?.communication;
  if (!isObject(card) || card.plane !== 'exocom' || !Array.isArray(card.messages) || card.messages.length < 1 || card.messages.length > 64) return false;
  if (has(card, 'omitted') && (!Number.isSafeInteger(card.omitted) || card.omitted <= 0)) return false;
  if (has(card, 'truncated') && typeof card.truncated !== 'boolean') return false;
  let total = 0;
  for (const item of card.messages) {
    if (!isObject(item) || typeof item.text !== 'string' || item.text.length > 8000) return false;
    total += item.text.length;
    for (const [key, max] of [['from', 120], ['id', 120], ['kind', 40]]) {
      if (has(item, key) && (typeof item[key] !== 'string' || item[key].length > max)) return false;
    }
  }
  return total <= 16000;
}

export function isExocomStart(event) {
  return event?.type === 'before_agent_start' && event.messageType === 'custom' && isExocomMessage(event.message);
}

function fingerprint(message) {
  const c = message.details.communication;
  return JSON.stringify([message.customType, message.timestamp, message.content, message.display, c.plane,
    c.messages.map(m => [m.text, m.from ?? null, m.id ?? null, m.kind ?? null]), c.omitted ?? null, c.truncated ?? null]);
}
const isExocomCustom = m => m?.role === 'custom' && m.customType === 'exocom_received';
// Native pi-persona injects this context after the trigger; it is not a second prompt.
const isClock = m => m?.customType === 'pi-persona-clock' && m.display === false && typeof m.content === 'string' && !!m.content.trim() && m.content.length <= 65536;
// Storage regenerates the timestamp. Compare only the persisted custom payload,
// with object keys canonicalized, retaining all metadata rather than inventing IDs.
function captureFingerprint(m) {
  const canonical = value => {
    if (Array.isArray(value)) return value.map(canonical);
    if (isObject(value)) return Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical(value[k])]));
    return value;
  };
  return JSON.stringify(canonical([m.customType, m.content, m.display, m.details]));
}
function scope(ctx, idle = false) {
  try {
    if (ctx.mode !== 'tui' || (idle && (!ctx.isIdle() || ctx.hasPendingMessages()))) return undefined;
    const session = ctx.sessionManager.getSessionId(), leaf = ctx.sessionManager.getLeafId();
    if (typeof session !== 'string' || !session || (leaf !== null && (typeof leaf !== 'string' || !leaf))) return undefined;
    return { session, leaf };
  } catch { return undefined; }
}
function sameSession(ctx, saved, idle = false) {
  const current = scope(ctx, idle);
  return !!current && current.session === saved.session;
}

export function createExocomReplyTracker({ onReply }) {
  let state;
  const invalidate = () => { state = undefined; };
  const fail = () => { invalidate(); return false; };
  return {
    invalidate,
    beforeAgentStart(event, ctx) {
      const current = scope(ctx);
      if (state || !current || !isExocomStart(event)) return fail();
      state = { ...current, anchor: fingerprint(event.message), phase: 'ready', seen: false }; return true;
    },
    agentStart(event, ctx) {
      if (!state || state.phase !== 'ready' || !sameSession(ctx, state) || event?.type !== 'agent_start') return fail();
      state.phase = 'running'; return true;
    },
    messageStart(event, ctx) {
      if (!state || state.phase !== 'running' || !sameSession(ctx, state) || event?.type !== 'message_start') return fail();
      const m = event.message;
      if (isExocomCustom(m)) {
        if (state.seen || !isExocomMessage(m) || fingerprint(m) !== state.anchor) return fail();
        state.seen = true; return true;
      }
      if (m?.role === 'system') return true;
      if (m?.role === 'custom') return state.seen && isClock(m) ? true : fail();
      if (!state.seen || !['assistant', 'toolResult'].includes(m?.role)) return fail();
      return true;
    },
    agentEnd(event, ctx) {
      if (!state || state.phase !== 'running' || !state.seen || !sameSession(ctx, state) || event?.type !== 'agent_end' || !Array.isArray(event.messages)) return fail();
      const messages = event.messages;
      const anchors = messages.map((m, i) => isExocomMessage(m) && fingerprint(m) === state.anchor ? i : -1).filter(i => i !== -1);
      if (anchors.length !== 1) return fail();
      const index = anchors[0];
      if (messages.some((m, i) => i !== index && (isExocomCustom(m) || m?.role === 'user')) || messages.slice(0, index).some(m => m?.role !== 'system')) return fail();
      const after = messages.slice(index + 1);
      if (after.some(m => !['assistant', 'toolResult', 'system', 'custom'].includes(m?.role) || (m.role === 'custom' && !isClock(m)))) return fail();
      const assistants = after.filter(m => m.role === 'assistant');
      if (!assistants.length || assistants.slice(0, -1).some(m => m.stopReason !== 'toolUse')) return fail();
      const last = assistants.at(-1);
      if (last.stopReason !== 'stop' || !Array.isArray(last.content) || !last.content.every(p => (p?.type === 'text' && typeof p.text === 'string') || p?.type === 'thinking')) return fail();
      const text = last.content.filter(p => p.type === 'text' && p.text.trim()).map(p => p.text).join('\n');
      if (!text.trim()) return fail();
      state.phase = 'candidate'; state.candidate = text; return true;
    },
    settled(event, ctx) {
      if (!state || state.phase !== 'candidate' || event?.type !== 'agent_settled' || event.aborted !== false || !sameSession(ctx, state, true)) return fail();
      const text = state.candidate; invalidate(); onReply(text, ctx); return true;
    },
  };
}

function branchSnapshot(ctx, leaf) {
  try {
    const branch = ctx.sessionManager.getBranch();
    if (!Array.isArray(branch) || branch.some(e => !isObject(e) || typeof e.id !== 'string' || !e.id) || new Set(branch.map(e => e.id)).size !== branch.length || (branch.at(-1)?.id ?? null) !== leaf) return undefined;
    return branch;
  } catch { return undefined; }
}

// Completion tolerance is playback-only. Recording callers keep the default.
export function createExocomCaptureScope(ctx, { acceptCompletion = false } = {}) {
  const isUpdate = m => isExocomMessage(m) || (acceptCompletion && isNativeCompletionMessage(m));
  let exocom = false;
  const initial = scope(ctx);
  const initialBranch = initial && branchSnapshot(ctx, initial.leaf);
  const ids = initialBranch?.map(e => e.id);
  const registered = new Map();
  function permits(currentCtx) {
    const current = scope(currentCtx);
    if (!initial || !current || current.session !== initial.session) return false;
    if (!registered.size) return current.leaf === initial.leaf;
    if (!ids) return false;
    const branch = branchSnapshot(currentCtx, current.leaf);
    if (!branch || branch.length < ids.length || ids.some((id, i) => branch[i].id !== id)) return false;
    const counts = new Map(); let seen = false;
    try {
      for (const entry of branch.slice(ids.length)) {
        if (entry.type === 'custom') continue; // SDK context projection ignores extension state.
        if (entry.type === 'custom_message') {
          if (entry.customType === 'exocom_received' || (acceptCompletion && entry.customType === 'pi-persona')) {
            const m = { ...entry, role: 'custom', timestamp: 0 };
            if (!isUpdate(m)) return false;
            const key = captureFingerprint(m), count = (counts.get(key) ?? 0) + 1;
            if (count > (registered.get(key) ?? 0)) return false;
            counts.set(key, count); seen = true;
          } else if (!seen || !isClock(entry)) return false;
          continue;
        }
        if (entry.type !== 'message' || !isObject(entry.message)) return false;
        const m = entry.message;
        if (m.role === 'system') continue;
        if (!seen || !['assistant', 'toolResult'].includes(m.role)) return false;
      }
      return true;
    } catch { return false; }
  }
  return {
    permits,
    hasExocom: () => exocom,
    hasUpdates: () => registered.size > 0,
    acceptStart(event, currentCtx) {
      if (!(isExocomStart(event) || (acceptCompletion && isNativeCompletionStart(event))) || !ids) return false;
      const current = scope(currentCtx);
      const branch = current && current.session === initial.session && branchSnapshot(currentCtx, current.leaf);
      if (!branch || branch.length < ids.length || ids.some((id, i) => branch[i].id !== id)) return false;
      if (registered.size ? !permits(currentCtx) : branch.slice(ids.length).some(entry => entry.type !== 'custom')) return false;
      try {
        const key = captureFingerprint(event.message); registered.set(key, (registered.get(key) ?? 0) + 1);
        exocom ||= isExocomStart(event); return true;
      } catch { return false; }
    },
  };
}
