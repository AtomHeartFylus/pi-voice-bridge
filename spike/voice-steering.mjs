// Separate from Exocom's capture scope: only natural continuation of the
// captured branch is allowed, never a new user or custom-message turn.
export function createSteeringCaptureScope(ctx) {
  let session, ids;
  function snapshot(current) {
    const sm = current.sessionManager;
    const branch = sm.getBranch();
    if (!Array.isArray(branch) || branch.some(e => !e || typeof e.id !== 'string' || !e.id) ||
        new Set(branch.map(e => e.id)).size !== branch.length ||
        (branch.at(-1)?.id ?? null) !== sm.getLeafId()) return undefined;
    return branch;
  }
  try {
    session = ctx.sessionManager.getSessionId();
    const branch = snapshot(ctx);
    if (typeof session !== 'string' || !session || !branch) return { permits: () => false };
    ids = branch.map(e => e.id);
  } catch { return { permits: () => false }; }
  return {
    permits(current) {
      try {
        if (current.sessionManager.getSessionId() !== session || current.hasPendingMessages()) return false;
        const branch = snapshot(current);
        if (!branch || branch.length < ids.length || ids.some((id, i) => branch[i].id !== id)) return false;
        return branch.slice(ids.length).every(entry =>
          (entry.type === 'custom' && entry.customType === 'pi-persona-todos') ||
          (entry.type === 'message' && ['assistant', 'toolResult', 'system'].includes(entry.message?.role)));
      } catch { return false; }
    },
  };
}
