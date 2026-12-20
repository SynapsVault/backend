import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getWorkerStatus,
  recordWorkerFailure,
  recordWorkerPass,
  setWorkerLeader,
} from "./workerStatus.js";

describe("workerStatus (#332)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    setWorkerLeader(false);
    setWorkerLeader(true);
  });

  afterEach(() => {
    setWorkerLeader(false);
    vi.useRealTimers();
  });

  it("initializes workers with null timestamps and zero consecutive failures", () => {
    const status = getWorkerStatus();
    expect(status.isLeader).toBe(true);
    expect(status.workers.retryPending).toEqual({
      lastSuccessAt: null,
      consecutiveFailures: 0,
      lastFailureAt: null,
    });
  });

  it("increments consecutiveFailures on each failure and updates lastFailureAt", () => {
    recordWorkerFailure("webhookOutbox");
    expect(getWorkerStatus().workers.webhookOutbox).toEqual({
      lastSuccessAt: null,
      consecutiveFailures: 1,
      lastFailureAt: "2026-01-01T00:00:00.000Z",
    });

    vi.setSystemTime(new Date("2026-01-01T00:01:00.000Z"));
    recordWorkerFailure("webhookOutbox");
    expect(getWorkerStatus().workers.webhookOutbox).toEqual({
      lastSuccessAt: null,
      consecutiveFailures: 2,
      lastFailureAt: "2026-01-01T00:01:00.000Z",
    });
  });

  it("resets consecutiveFailures to 0 on success while preserving lastFailureAt", () => {
    recordWorkerFailure("eventListener");
    recordWorkerFailure("eventListener");
    expect(getWorkerStatus().workers.eventListener.consecutiveFailures).toBe(2);

    vi.setSystemTime(new Date("2026-01-01T00:02:00.000Z"));
    recordWorkerPass("eventListener");

    expect(getWorkerStatus().workers.eventListener).toEqual({
      lastSuccessAt: "2026-01-01T00:02:00.000Z",
      consecutiveFailures: 0,
      lastFailureAt: "2026-01-01T00:00:00.000Z",
    });
  });

  it("clears both pass and failure history when transitioning to standby", () => {
    recordWorkerPass("idempotencyCleanup");
    recordWorkerFailure("idempotencyCleanup");

    setWorkerLeader(false);
    const status = getWorkerStatus();
    expect(status.isLeader).toBe(false);
    expect(status.workers.idempotencyCleanup).toEqual({
      lastSuccessAt: null,
      consecutiveFailures: 0,
      lastFailureAt: null,
    });
  });

  it("does not expose exception text in status responses", () => {
    recordWorkerFailure("uploadTempSweep");
    const serialized = JSON.stringify(getWorkerStatus());
    const infoKeys = Object.keys(getWorkerStatus().workers.uploadTempSweep);
    expect(infoKeys).toEqual(["lastSuccessAt", "consecutiveFailures", "lastFailureAt"]);
    expect(serialized).not.toContain("error");
    expect(serialized).not.toContain("message");
  });
});
