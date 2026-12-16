import { cacheHits, cacheMisses } from "./metrics.js";

// Generic in-memory cache with per-entry expiry. Generalizes the bespoke
// price cache in stellarRegistry.ts so other short-lived caches (catalog reads,
// idempotency records) share one well-tested implementation.
//
// Single-process only: state lives in a Map and is not shared across replicas
// or preserved across restarts. That is sufficient for the cut-DB-load and
// retry-dedupe use cases it backs.

interface Entry<T> {
  value: T;
  expiresAt: number;
}

export interface TtlCache<T> {
  /** Returns the value if present and unexpired; evicts and returns undefined otherwise. */
  get(key: string): T | undefined;
  /** Stores a value, expiring after ttlMs (falls back to the cache's default TTL). */
  set(key: string, value: T, ttlMs?: number): void;
  delete(key: string): void;
  clear(): void;
  /**
   * Returns the cached value when fresh; otherwise loads it via `loader`,
   * collapsing concurrent calls for the same key into a single in-flight load.
   * Distinct keys load independently. A rejected load clears the pending entry
   * so a later call can retry.
   */
  getOrLoad(key: string, loader: () => Promise<T>, ttlMs?: number): Promise<T>;
  /** Number of stored entries (expired ones count until they are next read). */
  readonly size: number;
}

export interface TtlCacheOptions {
  defaultTtlMs: number;
  /** Injectable clock for deterministic tests. Defaults to Date.now. */
  now?: () => number;
  /**
   * Optional cap on the number of stored entries. When inserting a new key at
   * capacity, the cache first probes up to {@link MAX_EXPIRED_RECLAIM_PROBES}
   * entries via a rotating cursor to reclaim an expired slot in O(1) bounded
   * worst-case time (O(1) auxiliary space), falling back to evicting the
   * oldest inserted key (FIFO) only when no expired entry is found (#316, #393).
   */
  maxSize?: number;
  /**
   * When set, tracks get() hits/misses via prom-client counters under this
   * label value. The metrics are already registered in metrics.ts as
   * cache_hits_total and cache_misses_total.
   */
  cacheName?: string;
}

/**
 * Upper bound on entries inspected per capacity-triggered insertion (#393).
 *
 * Complexity:
 * - Time per `set()` at capacity: at most `min(store.size, 64)` probe steps,
 *   so worst-case work is strictly O(1) bounded regardless of `maxSize`.
 * - Auxiliary space: O(1) (a single rotating `Map` iterator cursor).
 * - Eviction order when all probed entries are fresh: strict FIFO via
 *   `store.keys().next()`.
 */
export const MAX_EXPIRED_RECLAIM_PROBES = 64;

// Factory so callers (and tests) hold their own isolated instance rather than
// sharing module-level state.
export function createTtlCache<T>(options: TtlCacheOptions): TtlCache<T> {
  const store = new Map<string, Entry<T>>();
  // In-flight loads keyed by cache key, so concurrent misses share one load.
  const pending = new Map<string, Promise<T>>();
  const now = options.now ?? Date.now;
  const defaultTtlMs = options.defaultTtlMs;
  const maxSize = options.maxSize;
  const cacheName = options.cacheName;
  let sweepIterator: IterableIterator<[string, Entry<T>]> | null = null;

  function reclaimExpiredOrEvictOldest(currentTime: number): void {
    if (maxSize === undefined || store.size < maxSize) return;

    const probeLimit = Math.min(store.size, MAX_EXPIRED_RECLAIM_PROBES);
    for (let probed = 0; probed < probeLimit && store.size >= maxSize; probed++) {
      if (!sweepIterator) {
        sweepIterator = store.entries();
      }
      let next = sweepIterator.next();
      if (next.done) {
        sweepIterator = store.entries();
        next = sweepIterator.next();
        if (next.done) break;
      }
      const [candidateKey, candidateEntry] = next.value;
      if (currentTime >= candidateEntry.expiresAt) {
        store.delete(candidateKey);
      }
    }

    if (store.size >= maxSize) {
      const oldest = store.keys().next().value;
      if (oldest !== undefined) store.delete(oldest);
    }
  }

  return {
    get(key) {
      const entry = store.get(key);
      if (!entry) {
        if (cacheName) cacheMisses.inc({ cache: cacheName });
        return undefined;
      }
      if (now() >= entry.expiresAt) {
        store.delete(key);
        if (cacheName) cacheMisses.inc({ cache: cacheName });
        return undefined;
      }
      if (cacheName) cacheHits.inc({ cache: cacheName });
      return entry.value;
    },
    set(key, value, ttlMs) {
      const currentTime = now();
      if (maxSize !== undefined && maxSize <= 0) {
        store.delete(key);
        return;
      }
      // Re-inserting refreshes the value; only enforce the cap when adding a
      // genuinely new key, reclaiming expired slots before falling back to FIFO.
      if (maxSize !== undefined && !store.has(key) && store.size >= maxSize) {
        reclaimExpiredOrEvictOldest(currentTime);
      }
      store.set(key, { value, expiresAt: currentTime + (ttlMs ?? defaultTtlMs) });
    },
    getOrLoad(key, loader, ttlMs) {
      const cached = this.get(key);
      if (cached !== undefined) return Promise.resolve(cached);

      const inFlight = pending.get(key);
      if (inFlight) return inFlight;

      const promise = (async () => {
        try {
          const value = await loader();
          this.set(key, value, ttlMs);
          return value;
        } finally {
          // Clear on both success and failure; on failure this lets a retry
          // start a fresh load rather than reusing a rejected promise.
          pending.delete(key);
        }
      })();
      pending.set(key, promise);
      return promise;
    },
    delete(key) {
      store.delete(key);
      pending.delete(key);
    },
    clear() {
      store.clear();
      pending.clear();
      sweepIterator = null;
    },
    get size() {
      return store.size;
    },
  };
}
