import { describe, it, expect, beforeEach } from "vitest";
import { createTtlCache, MAX_EXPIRED_RECLAIM_PROBES } from "./ttlCache.js";
import { cacheHits, cacheMisses } from "./metrics.js";

beforeEach(() => {
  cacheHits.reset();
  cacheMisses.reset();
});

// A controllable clock so expiry is deterministic without real timers.
function fakeClock(start = 0) {
  let t = start;
  return {
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    },
  };
}

describe("createTtlCache", () => {
  it("returns a stored value within the TTL", () => {
    const clock = fakeClock();
    const cache = createTtlCache<number>({ defaultTtlMs: 1000, now: clock.now });

    cache.set("a", 42);
    clock.advance(999);

    expect(cache.get("a")).toBe(42);
  });

  it("evicts and returns undefined once the entry expires", () => {
    const clock = fakeClock();
    const cache = createTtlCache<number>({ defaultTtlMs: 1000, now: clock.now });

    cache.set("a", 42);
    clock.advance(1000);

    expect(cache.get("a")).toBeUndefined();
    // A second read still misses (entry was evicted, not just hidden).
    expect(cache.get("a")).toBeUndefined();
  });

  it("returns undefined for a key that was never set", () => {
    const cache = createTtlCache<number>({ defaultTtlMs: 1000 });
    expect(cache.get("missing")).toBeUndefined();
  });

  it("honors a per-entry TTL override", () => {
    const clock = fakeClock();
    const cache = createTtlCache<string>({ defaultTtlMs: 1000, now: clock.now });

    cache.set("short", "x", 100);
    clock.advance(150);

    expect(cache.get("short")).toBeUndefined();
  });

  it("delete and clear remove entries", () => {
    const cache = createTtlCache<string>({ defaultTtlMs: 1000 });

    cache.set("a", "1");
    cache.set("b", "2");
    cache.delete("a");
    expect(cache.get("a")).toBeUndefined();
    expect(cache.get("b")).toBe("2");

    cache.clear();
    expect(cache.get("b")).toBeUndefined();
  });

  it("evicts the oldest key (FIFO) when maxSize is exceeded (#316)", () => {
    const cache = createTtlCache<string>({ defaultTtlMs: 1000, maxSize: 2 });

    cache.set("a", "1");
    cache.set("b", "2");
    cache.set("c", "3"); // exceeds cap -> evicts oldest ("a")

    expect(cache.get("a")).toBeUndefined();
    expect(cache.get("b")).toBe("2");
    expect(cache.get("c")).toBe("3");
  });

  it("re-setting an existing key does not trigger eviction", () => {
    const cache = createTtlCache<string>({ defaultTtlMs: 1000, maxSize: 2 });

    cache.set("a", "1");
    cache.set("b", "2");
    cache.set("a", "updated"); // existing key -> no growth, no eviction

    expect(cache.get("a")).toBe("updated");
    expect(cache.get("b")).toBe("2");
  });

  it("reclaims expired newer entries under capacity pressure so live older entries survive (#393)", () => {
    const clock = fakeClock(1_000);
    const cache = createTtlCache<string>({
      defaultTtlMs: 10_000,
      maxSize: 3,
      now: clock.now,
    });

    cache.set("older-live", "keep-me", 10_000);
    cache.set("newer-short", "expire-me", 50);
    cache.set("middle-live", "keep-me-too", 10_000);

    clock.advance(100); // t = 1100: "newer-short" has expired, others remain live
    cache.set("incoming", "fresh", 10_000);

    expect(cache.size).toBe(3);
    expect(cache.get("older-live")).toBe("keep-me");
    expect(cache.get("middle-live")).toBe("keep-me-too");
    expect(cache.get("incoming")).toBe("fresh");
    expect(cache.get("newer-short")).toBeUndefined();
  });

  it("retains strict FIFO eviction order when all entries are still fresh (#393)", () => {
    const clock = fakeClock(0);
    const cache = createTtlCache<string>({
      defaultTtlMs: 5_000,
      maxSize: 3,
      now: clock.now,
    });

    cache.set("first", "1", 5_000);
    clock.advance(10);
    cache.set("second", "2", 5_000);
    clock.advance(10);
    cache.set("third", "3", 5_000);
    clock.advance(10);

    cache.set("fourth", "4", 5_000);
    expect(cache.get("first")).toBeUndefined();
    expect(cache.get("second")).toBe("2");
    expect(cache.get("third")).toBe("3");
    expect(cache.get("fourth")).toBe("4");
  });

  it("advances the bounded probe cursor across larger caches to reclaim expired slots beyond the probe window (#393)", () => {
    const clock = fakeClock(0);
    const totalCap = MAX_EXPIRED_RECLAIM_PROBES + 20;
    const livePrefixCount = MAX_EXPIRED_RECLAIM_PROBES + 5;
    const cache = createTtlCache<number>({
      defaultTtlMs: 10_000,
      maxSize: totalCap,
      now: clock.now,
    });

    for (let i = 0; i < livePrefixCount; i++) {
      cache.set(`live-${i}`, i, 10_000);
    }
    for (let i = livePrefixCount; i < totalCap; i++) {
      cache.set(`short-${i}`, i, 50);
    }

    clock.advance(100); // short-* entries are now expired beyond the first probe window

    // First insert scans the first 64 live entries (bounded work) and falls back to FIFO once;
    // second insert continues from index 64, reaches the expired region, and reclaims an expired slot.
    cache.set("new-1", 1001, 10_000);
    cache.set("new-2", 1002, 10_000);

    expect(cache.size).toBe(totalCap);
    expect(cache.get("live-1")).toBe(1);
    expect(cache.get("new-1")).toBe(1001);
    expect(cache.get("new-2")).toBe(1002);
  });

  describe("metrics (#284)", () => {
    async function counterValue(counter: typeof cacheHits, cache: string): Promise<number | undefined> {
      return (await counter.get()).values.find((v) => v.labels.cache === cache)?.value;
    }

    it("increments cache_hits_total on get() hit", async () => {
      const cache = createTtlCache<string>({ defaultTtlMs: 1000, cacheName: "test" });
      cache.set("k", "v");
      cache.get("k");
      expect(await counterValue(cacheHits, "test")).toBe(1);
    });

    it("increments cache_misses_total on get() miss", async () => {
      const cache = createTtlCache<string>({ defaultTtlMs: 1000, cacheName: "test" });
      cache.get("nonexistent");
      expect(await counterValue(cacheMisses, "test")).toBe(1);
    });

    it("increments cache_misses_total on expired entry", async () => {
      const clock = fakeClock();
      const cache = createTtlCache<string>({
        defaultTtlMs: 100,
        now: clock.now,
        cacheName: "test",
      });
      cache.set("k", "v");
      clock.advance(100);
      cache.get("k");
      expect(await counterValue(cacheMisses, "test")).toBe(1);
    });

    it("does not register metrics when cacheName is omitted", async () => {
      const cache = createTtlCache<string>({ defaultTtlMs: 1000 });
      cache.set("k", "v");
      cache.get("k");
      cache.get("missing");
      expect((await cacheHits.get()).values).toHaveLength(0);
      expect((await cacheMisses.get()).values).toHaveLength(0);
    });
  });
});
