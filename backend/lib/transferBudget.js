'use strict';

/**
 * Per-key and global download byte budgets (fixed windows).
 *
 * A limit of 0 disables that dimension. All state is in memory, so budgets
 * reset when the process restarts and are per instance.
 */
function createTransferBudget(opts = {}) {
  const {
    perKeyBytes = 0,
    perKeyWindowMs = 3600000,
    globalBytes = 0,
    globalWindowMs = 86400000,
    maxKeys = 50000,
    now = Date.now,
  } = opts;

  const keyed = new Map();
  let globalBucket = null;

  function fresh(windowMs) {
    return { used: 0, resetAt: now() + windowMs };
  }

  function keyBucket(key) {
    let b = keyed.get(key);
    if (b && now() >= b.resetAt) {
      keyed.delete(key);
      b = undefined;
    }
    if (!b) {
      if (keyed.size >= maxKeys) {
        sweep();
        if (keyed.size >= maxKeys) {
          keyed.delete(keyed.keys().next().value); // oldest entry
        }
      }
      b = fresh(perKeyWindowMs);
      keyed.set(key, b);
    }
    return b;
  }

  function theGlobal() {
    if (!globalBucket || now() >= globalBucket.resetAt) globalBucket = fresh(globalWindowMs);
    return globalBucket;
  }

  function remaining(key) {
    let r = Infinity;
    if (perKeyBytes > 0) r = Math.min(r, perKeyBytes - keyBucket(key).used);
    if (globalBytes > 0) r = Math.min(r, globalBytes - theGlobal().used);
    return r < 0 ? 0 : r;
  }

  function consume(key, bytes) {
    if (perKeyBytes > 0) keyBucket(key).used += bytes;
    if (globalBytes > 0) theGlobal().used += bytes;
    return remaining(key);
  }

  // Seconds until the window that is currently blocking this key resets.
  function retryAfterSeconds(key, bytes = 1) {
    let ms = 0;
    if (perKeyBytes > 0 && perKeyBytes - keyBucket(key).used < bytes) ms = Math.max(ms, keyBucket(key).resetAt - now());
    if (globalBytes > 0 && globalBytes - theGlobal().used < bytes) ms = Math.max(ms, theGlobal().resetAt - now());
    if (ms === 0) {
      // Not blocked on a limit: report the shortest window reset as a hint.
      const candidates = [];
      if (perKeyBytes > 0) candidates.push(keyBucket(key).resetAt - now());
      if (globalBytes > 0) candidates.push(theGlobal().resetAt - now());
      ms = candidates.length ? Math.min(...candidates) : 0;
    }
    return Math.max(1, Math.ceil(ms / 1000));
  }

  // Which limit cannot cover `bytes`: 'client', 'global', or null if neither blocks.
  function blockedBy(key, bytes = 1) {
    if (perKeyBytes > 0 && perKeyBytes - keyBucket(key).used < bytes) return 'client';
    if (globalBytes > 0 && globalBytes - theGlobal().used < bytes) return 'global';
    return null;
  }

  function sweep() {
    const t = now();
    for (const [k, b] of keyed) {
      if (t >= b.resetAt) keyed.delete(k);
    }
  }

  return {
    remaining,
    consume,
    retryAfterSeconds,
    blockedBy,
    sweep,
    size: () => keyed.size,
    enabled: perKeyBytes > 0 || globalBytes > 0,
  };
}

module.exports = { createTransferBudget };
