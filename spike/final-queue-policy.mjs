// Shared in-memory bounds for the generic final reader and collector. Nothing here is persisted.
// Units are UTF-16 code units (String.length) of the full retained text, counted until the item is removed.
export const FINAL_QUEUE_LIMITS = Object.freeze({ maxMessages: 64, maxUnits: 262144, maxRecentIds: 512 });

export function resolveFinalQueueLimits(overrides = {}) {
  const result = { ...FINAL_QUEUE_LIMITS };
  for (const [key, value] of Object.entries(overrides ?? {})) {
    if (!Object.hasOwn(FINAL_QUEUE_LIMITS, key)) throw new TypeError(`Unknown final queue limit: ${key}`);
    if (!Number.isSafeInteger(value) || value < 1) throw new TypeError(`${key} must be a positive safe integer`);
    result[key] = value;
  }
  return Object.freeze(result);
}

// Bounded insertion-order set. Deduplication through it is a finite window (queued items are protected separately by
// their owner), not a forever guarantee: the oldest key is forgotten once more than `max` newer keys were added.
export function createRecentIds(max) {
  const keys = new Set();
  return {
    has: key => keys.has(key),
    add(key) {
      if (keys.has(key)) return;
      keys.add(key);
      while (keys.size > max) keys.delete(keys.values().next().value);
    },
    get size() { return keys.size; },
  };
}
