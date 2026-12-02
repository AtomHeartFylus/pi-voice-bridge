// Native pi-persona buildSettlementDetails snapshot, not worker prose.
// Like Exocom metadata, this is local attribution, not authentication against
// another trusted extension running in the same Pi process.
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
export function isNativeCompletionMessage(message) {
  if (!object(message) || message.role !== 'custom' || message.customType !== 'pi-persona' || message.display !== true || !Number.isFinite(message.timestamp) || typeof message.content !== 'string' || !message.content.trim() || message.content.length > 65536) return false;
  const s = message.details?.settlement;
  if (!object(s) || !['done', 'failed', 'stopped'].every(k => Number.isSafeInteger(s[k]) && s[k] >= 0 && s[k] <= 1000000) || !Array.isArray(s.runs)) return false;
  const total = s.done + s.failed + s.stopped;
  if (!total || s.runs.length !== Math.min(total, 256)) return false;
  const counts = { done: 0, failed: 0, stopped: 0 }, ids = new Set();
  for (const row of s.runs) {
    if (!object(row) || typeof row.id !== 'string' || !row.id.trim() || row.id.length > 120 || ids.has(row.id) || !Object.hasOwn(counts, row.status) || (row.duration !== undefined && (typeof row.duration !== 'string' || row.duration.length > 32))) return false;
    ids.add(row.id); counts[row.status]++;
  }
  return Object.keys(counts).every(k => counts[k] <= s[k]);
}
export const isNativeCompletionStart = event => event?.type === 'before_agent_start' && event.messageType === 'custom' && isNativeCompletionMessage(event.message);
