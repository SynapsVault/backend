import { afterEach, describe, expect, it, vi } from "vitest";
import { CircuitBreaker } from "./circuitBreaker.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("CircuitBreaker", () => {
  it("counts consecutive failures and opens at the configured threshold", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const cb = new CircuitBreaker("test", 3, 2, 10_000);
    const fn = vi.fn().mockRejectedValue(new Error("boom"));

    for (let i = 0; i < 2; i++) {
      await expect(cb.call(fn)).rejects.toThrow("boom");
      expect(cb.getState()).toBe("CLOSED");
    }

    await expect(cb.call(fn)).rejects.toThrow("boom");
    expect(cb.getState()).toBe("OPEN");
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it("suppresses callbacks while open before cooldown elapses", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const cb = new CircuitBreaker("test", 2, 2, 10_000);
    const fn = vi.fn().mockRejectedValue(new Error("boom"));

    await expect(cb.call(fn)).rejects.toThrow("boom");
    await expect(cb.call(fn)).rejects.toThrow("boom");
    expect(cb.getState()).toBe("OPEN");

    const suppressed = vi.fn().mockResolvedValue("ok");
    vi.advanceTimersByTime(9_999);
    await expect(cb.call(suppressed)).rejects.toThrow("Circuit [test] is OPEN — rejecting call");
    expect(suppressed).not.toHaveBeenCalled();
    expect(cb.getState()).toBe("OPEN");
  });

  it("renews cooldown when a half-open probe fails", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const cb = new CircuitBreaker("test", 2, 2, 10_000);
    const fail = vi.fn().mockRejectedValue(new Error("boom"));

    await expect(cb.call(fail)).rejects.toThrow("boom");
    await expect(cb.call(fail)).rejects.toThrow("boom");
    expect(cb.getState()).toBe("OPEN");

    vi.advanceTimersByTime(10_000);
    const probe = vi.fn().mockRejectedValue(new Error("probe failed"));
    await expect(cb.call(probe)).rejects.toThrow("probe failed");
    expect(probe).toHaveBeenCalledTimes(1);
    expect(cb.getState()).toBe("OPEN");

    // cooldown renewed from probe failure time (t=10s) for another 10s
    vi.advanceTimersByTime(9_999);
    const suppressed = vi.fn().mockResolvedValue("ok");
    await expect(cb.call(suppressed)).rejects.toThrow("Circuit [test] is OPEN — rejecting call");
    expect(suppressed).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    const probe2 = vi.fn().mockResolvedValue("recovered");
    await expect(cb.call(probe2)).resolves.toBe("recovered");
    expect(probe2).toHaveBeenCalledTimes(1);
  });

  it("recovers after configured successful probes in half-open state", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const cb = new CircuitBreaker("test", 1, 2, 5_000);
    const fail = vi.fn().mockRejectedValue(new Error("boom"));

    await expect(cb.call(fail)).rejects.toThrow("boom");
    expect(cb.getState()).toBe("OPEN");

    vi.advanceTimersByTime(5_000);
    const ok = vi.fn().mockResolvedValue("ok");
    await expect(cb.call(ok)).resolves.toBe("ok");
    expect(cb.getState()).toBe("HALF_OPEN"); // 1/2 successes

    await expect(cb.call(ok)).resolves.toBe("ok");
    expect(cb.getState()).toBe("CLOSED");
    expect(ok).toHaveBeenCalledTimes(2);

    // closed state allows normal calls and resets failure count
    const ok2 = vi.fn().mockResolvedValue("fine");
    await expect(cb.call(ok2)).resolves.toBe("fine");
    expect(cb.getState()).toBe("CLOSED");
  });
});
