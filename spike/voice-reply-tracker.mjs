// Local attribution only: source + text are not a native submission identity.
const validText = text => typeof text === 'string' && text.length <= 4096 && text.isWellFormed() && !!text.trim() && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/u.test(text) && !/^\s*[/!]/u.test(text);

function userText(message) {
  if (typeof message?.content === 'string') return message.content;
  if (!Array.isArray(message?.content) || !message.content.every(part => part?.type === 'text' && typeof part.text === 'string')) return undefined;
  return message.content.map(part => part.text).join('');
}

export function createVoiceReplyTracker({ onReply, now = Date.now, ttlMs = 5000 }) {
  let draft, state;
  const invalidate = () => { draft = undefined; state = undefined; };
  const scope = (ctx, idle = true) => {
    try {
      if (ctx.mode !== 'tui' || (idle && (!ctx.isIdle() || ctx.hasPendingMessages()))) return undefined;
      const session = ctx.sessionManager.getSessionId();
      const leaf = ctx.sessionManager.getLeafId();
      if (typeof session !== 'string' || !session || (leaf !== null && typeof leaf !== 'string')) return undefined;
      return { session, leaf };
    } catch { return undefined; }
  };
  const matches = (ctx, saved, leaf, idle) => {
    const current = scope(ctx, idle);
    return !!current && current.session === saved.session && (!leaf || current.leaf === saved.leaf);
  };
  const begin = (text, ctx, source, saved, f6At, submittedAt) => {
    const current = scope(ctx);
    const timestamp = now();
    if (!validText(text) || !current || (saved && (saved.session !== current.session || saved.leaf !== current.leaf)) || !Number.isFinite(timestamp) || !Number.isFinite(ttlMs) || ttlMs <= 0) { invalidate(); return false; }
    state = { phase: 'pending', text, source, f6At, submittedAt, ...current, deadline: timestamp + ttlMs };
    return true;
  };
  return {
    invalidate,
    markDraft(text, ctx, f6At) {
      invalidate();
      const current = scope(ctx);
      if (!current || !validText(text)) return false;
      draft = { text, f6At, ...current }; return true;
    },
    editDraft(beforeText, afterText, ctx) {
      if (!draft || !matches(ctx, draft, true, true) || beforeText !== draft.text || !validText(afterText)) { invalidate(); return false; }
      draft.text = afterText; return true;
    },
    draftText(ctx) {
      // A UI query without a draft must not destroy an in-flight submission/run.
      if (!draft) return undefined;
      try {
        if (draft && matches(ctx, draft, true, true) && ctx.ui.getEditorText() === draft.text) return draft.text;
      } catch {}
      invalidate(); return undefined;
    },
    submitDraft(text, ctx, submittedAt) {
      try {
        if (!draft || !matches(ctx, draft, true, true) || ctx.ui.getEditorText() !== draft.text || text !== draft.text.trim()) { invalidate(); return false; }
      } catch { invalidate(); return false; }
      const saved = draft;
      const accepted = begin(text, ctx, 'interactive', saved, saved.f6At, submittedAt);
      if (accepted) draft = undefined;
      return accepted;
    },
    armAuto(text, ctx, f6At, submittedAt) { invalidate(); return begin(text, ctx, 'extension', undefined, f6At, submittedAt); },
    input(event, ctx) {
      const current = state;
      const time = now();
      if (!current || current.phase !== 'pending' || !Number.isFinite(time) || time >= current.deadline || !matches(ctx, current, true, true) || event?.type !== 'input' || event.source !== current.source || event.text !== current.text || event.streamingBehavior !== undefined || (event.images?.length ?? 0) !== 0) { invalidate(); return false; }
      draft = undefined; current.phase = 'armed'; return true;
    },
    beforeAgentStart(event, ctx) {
      const time = now();
      // Native _startRun is already busy here; only input/arming/settled are idle.
      if (!state || state.phase !== 'armed' || !Number.isFinite(time) || time >= state.deadline || !matches(ctx, state, true, false) || event?.type !== 'before_agent_start' || event.messageType !== 'user' || event.prompt !== state.text || (event.images?.length ?? 0) !== 0) { invalidate(); return false; }
      state.phase = 'ready'; return true;
    },
    agentStart(event, ctx) {
      if (!state || state.phase !== 'ready' || !matches(ctx, state, false, false) || event?.type !== 'agent_start') { invalidate(); return false; }
      state.phase = 'running'; return true;
    },
    messageStart(event, ctx) {
      if (!state || state.phase !== 'running' || !matches(ctx, state, false, false) || event?.type !== 'message_start') { invalidate(); return false; }
      const message = event.message;
      if (message?.role === 'user') {
        if (state.anchor !== undefined || userText(message) !== state.text || !Number.isFinite(message.timestamp)) { invalidate(); return false; }
        state.anchor = message.timestamp; return true;
      }
      // Pi prepends system/tool declarations and may inject custom context after
      // the user. These are context, not separately-owned spoken responses.
      if (message?.role === 'system' || message?.role === 'custom') return true;
      if (state.anchor === undefined || (message?.role !== 'assistant' && message?.role !== 'toolResult')) { invalidate(); return false; }
      return true;
    },
    agentEnd(event, ctx) {
      if (!state || state.phase !== 'running' || !matches(ctx, state, false, false) || event?.type !== 'agent_end' || !Array.isArray(event.messages) || state.anchor === undefined) { invalidate(); return false; }
      const messages = event.messages;
      const anchors = messages.map((m, i) => m?.role === 'user' && m.timestamp === state.anchor && userText(m) === state.text ? i : -1).filter(i => i >= 0);
      if (anchors.length !== 1 || messages.some((m, i) => i !== anchors[0] && m?.role === 'user')) { invalidate(); return false; }
      const after = messages.slice(anchors[0] + 1);
      if (after.some(m => !['assistant', 'toolResult', 'system', 'custom'].includes(m?.role))) { invalidate(); return false; }
      const assistants = after.filter(m => m.role === 'assistant');
      if (!assistants.length || assistants.some(m => ['error', 'aborted', 'length'].includes(m.stopReason))) { invalidate(); return false; }
      const last = assistants.at(-1);
      if (last.stopReason !== 'stop' || !Array.isArray(last.content) || !last.content.every(p => (p?.type === 'text' && typeof p.text === 'string') || p?.type === 'thinking')) { invalidate(); return false; }
      const text = last.content.filter(p => p.type === 'text' && p.text.trim()).map(p => p.text).join('\n');
      if (!text.trim()) { invalidate(); return false; }
      state.phase = 'candidate'; state.candidate = text; return true;
    },
    settled(event, ctx) {
      if (!state || state.phase !== 'candidate' || event?.type !== 'agent_settled' || event.aborted !== false || !matches(ctx, state, false, true)) { invalidate(); return false; }
      const { candidate, f6At, submittedAt } = state;
      invalidate(); onReply(candidate, ctx, f6At, submittedAt); return true;
    },
  };
}
