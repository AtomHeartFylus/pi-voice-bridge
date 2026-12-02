import { isDeepStrictEqual } from 'node:util';

// All state is process-local. Call flush after persistence or a failed enqueue.
export function createOrchestratorFinalCollector({ isEligible, onFinal, onUnresolved = () => {} }) {
  const pending = [], seenObjects = new WeakSet(), delivered = new Map();
  let flushing = false;
  function report(item, reason) {
    if (item.reported) return;
    item.reported = true;
    try { onUnresolved({ session: item.session, id: item.id, text: item.text, reason }); } catch {}
  }
  function flush() {
    if (flushing) return;
    flushing = true;
    try {
      for (const item of [...pending]) {
        try {
          const sm = item.ctx.sessionManager;
          if (sm.getSessionId() !== item.session) { report(item, 'session unavailable'); break; }
          const branch = sm.getBranch();
          if (!Array.isArray(branch) || !item.prefix.every((id, i) => branch[i]?.id === id)) { report(item, 'branch unavailable'); break; }
          const entries = branch.filter(e => e?.type === 'message' && typeof e.id === 'string' && e.id && e.message?.role === 'assistant');
          const identity = entries.filter(e => e.message === item.message);
          const matches = identity.length ? identity : entries.filter(e => Number.isFinite(item.message.timestamp) && e.message.timestamp === item.message.timestamp && isDeepStrictEqual(e.message.content, item.message.content));
          const entry = matches.at(-1);
          if (!entry) { report(item, 'anchor unavailable'); break; }
          item.id = entry.id;
          let ids = delivered.get(item.session);
          if (!ids) delivered.set(item.session, ids = new Set());
          if (ids.has(item.id)) { pending.splice(pending.indexOf(item), 1); continue; }
          if (onFinal(item.text, { id: item.id, session: item.session, stopReason: item.message.stopReason }) !== true) { report(item, 'delivery rejected'); break; }
          ids.add(item.id);
          pending.splice(pending.indexOf(item), 1);
        } catch { report(item, 'anchor or delivery failed'); break; }
      }
    } finally { flushing = false; }
  }
  function agentEnd(event, ctx) {
    try {
      if (!isEligible(ctx) || event?.type !== 'agent_end' || !Array.isArray(event.messages)) return false;
      const message = event.messages.filter(m => m?.role === 'assistant').at(-1);
      if (!message || !['stop', 'length'].includes(message.stopReason) || !Array.isArray(message.content)) return false;
      const text = message.content.filter(p => p?.type === 'text' && typeof p.text === 'string').map(p => p.text).join('');
      if (!text.trim() || seenObjects.has(message)) return false;
      const sm = ctx.sessionManager, session = sm.getSessionId(), branch = sm.getBranch();
      if (typeof session !== 'string' || !session || !Array.isArray(branch) || branch.some(e => typeof e?.id !== 'string' || !e.id)) return false;
      seenObjects.add(message);
      pending.push({ message, text, session, ctx, prefix: branch.map(e => e.id), reported: false });
      flush();
      return true;
    } catch { return false; }
  }
  return { agentEnd, flush, snapshot: () => ({ pending: pending.map(({ text, session, id }) => ({ text, session, id })) }) };
}
