// Plain-Pi session, branch and editor guards shared by capture, playback and the
// optional final reader. Nothing here trusts message/event metadata: only the
// host's own session manager state decides whether a context is still current.
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// A TUI context's session and leaf, or undefined when either is unavailable.
// With idle=true the context must also be idle and have no queued user input.
export function sessionScope(ctx, { idle = false } = {}) {
  try {
    if (ctx.mode !== 'tui' || (idle && (!ctx.isIdle() || ctx.hasPendingMessages()))) return undefined;
    const session = ctx.sessionManager.getSessionId(), leaf = ctx.sessionManager.getLeafId();
    if (typeof session !== 'string' || !session || (leaf !== null && (typeof leaf !== 'string' || !leaf))) return undefined;
    return { session, leaf };
  } catch { return undefined; }
}

// The current branch, only when its entries have unique ids and end at the leaf.
export function branchSnapshot(ctx, leaf) {
  try {
    const branch = ctx.sessionManager.getBranch();
    if (!Array.isArray(branch) || branch.some(e => !isObject(e) || typeof e.id !== 'string' || !e.id) || new Set(branch.map(e => e.id)).size !== branch.length || (branch.at(-1)?.id ?? null) !== leaf) return undefined;
    return branch;
  } catch { return undefined; }
}

// Capture/playback belong to exactly one session leaf. Any new entry (including
// extension state) ends the scope; steering uses its own, separate scope.
export function createCaptureScope(ctx) {
  const initial = sessionScope(ctx);
  return {
    permits(current) {
      const now = sessionScope(current);
      return !!initial && !!now && now.session === initial.session && now.leaf === initial.leaf;
    },
  };
}

// True only when entryId is an assistant message on the CURRENT branch of session.
// Used to keep queued reader text from crossing branch/tree/session navigation.
export function isAssistantEntryOnBranch(ctx, session, entryId) {
  try {
    const current = sessionScope(ctx);
    if (!current || current.session !== session || typeof entryId !== 'string' || !entryId) return false;
    const branch = branchSnapshot(ctx, current.leaf);
    if (!branch) return false;
    return branch.some(e => isObject(e) && e.id === entryId && e.type === 'message' && e.message?.role === 'assistant');
  } catch { return false; }
}
